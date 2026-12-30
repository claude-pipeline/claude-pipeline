// #262 (live-database guard): what the PreToolUse guard decides for a Supabase MCP call (files-policy.mjs evaluateMcp calls evaluateSupabaseMcp, LAST: after every other rule that could deny the same
// call, so no later deny burns a go). Every hosted project is LIVE unless the owner declared it `dev` (db-refs.mjs). On a live project the read tools pass; execute_sql passes only as a fixed
// catalog template (live-db-catalog.mjs); every other execute_sql and every apply_migration passes only with an owner go bound to the sha256 of the call's exact `query` (and the project, and for a
// migration the name), consumed AT THE ATTEMPT with an exclusive-create marker (a failed or interrupted apply needs a new go, and the live state must be checked read-only first).
//
// A tripwire, not a boundary: the boundary is the agent not holding prod credentials.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { FUTURE_SKEW_MS, promptEntryOf, promptTextOf, realDirChain, replyBefore, replyBeforeToolUse } from './owner-go.mjs';
import { clickProvenance, readAsk, settlePendingClicks } from './owner-go-click.mjs';
import { autoEntry, isDevRef, readDbRefs, targetOf } from './db-refs.mjs';
import { commandName, implicitBindsOf, NAME_DISPATCHED, parallelProgram, REDEF_CMDS, REDEF_TABLE, replaceTokens, shellInvocation, SHELLS, WRAPPER_NAMES, wrapperWithoutProgram, ZSH_NAME_BINDERS } from './shell-parse.mjs';
import { matchCatalogQuery } from './live-db-catalog.mjs';
import { activeBinding, identify } from './mcp-servers.mjs';
import { ruleAt } from './command-fields.mjs';
import { isLoopHeaderOf, loopEpochName } from './git-policy.mjs';
import { DATA_MAX_CHARS, LIVE_DB_MAX_AGE_MS, canonicalDataSql, liveDbRecords, migrationLayout, migrationVersionOf, numberedMigrationReason, isShortBlock, parseGo, sha256Of, shortFormMatches, verifyBlock, withGitDeadline } from './live-db-go.mjs';
import { AUTO_MIN_CLAIM_MS, autoApply, claimGoMarker, claimNext, history } from './live-db-auto.mjs';

export { LIVE_DB_CONSUMED_REL } from './live-db-auto.mjs';
const PREFIX = '[claude-pipeline guard-files] live database:';
const CLI = 'node ~/.claude/pipeline/bin/pipeline.mjs';

export const SUPABASE_WRITE_NAMES = ['apply_migration', 'execute_sql', 'run_notebook', 'deploy_edge_function', 'create_edge_function_secret', 'create_branch', 'delete_branch', 'merge_branch', 'reset_branch', 'rebase_branch', 'create_project', 'pause_project', 'restore_project', 'create_notebook', 'delete_notebook'];
export const SUPABASE_READ_NAMES = ['list_tables', 'list_extensions', 'list_migrations', 'list_edge_functions', 'list_branches', 'list_projects', 'list_organizations', 'list_notebooks', 'get_project', 'get_organization', 'get_project_url', 'get_publishable_keys', 'get_advisors', 'get_edge_function', 'get_notebook', 'get_logs', 'query_logs', 'search_docs', 'generate_typescript_types'];

const parts = (tool) => String(tool).split('__');
export const lastSegment = (tool) => parts(tool).pop();
export const serverSegment = (tool) => parts(tool)[1] ?? '';
// Which calls are judged as Supabase (#687 widened this). The first rule that matches wins; `supabaseMatch` says which one, `isSupabaseTool` is its boolean:
//  1. the server segment has `supabase` in it ('name');
//  2. the tool name is one only a Supabase server has (SUPABASE_ONLY_NAMES): judged on any server, a renamed server in an unprotected .mcp.json (Fable F2) ('only-name');
//  3. the server is in the owner's registry (`state.servers`) ('registry');
//  4. an unreadable or invalid registry (`ok` false) hides that list, so every write name is judged on any server ('registry-broken': evaluateSupabaseMcp then denies with the registry error); a missing registry file is `ok` with an empty list;
//  5. only for the other eleven write names (GENERIC_SIGNATURES: create_branch, run_notebook, create_project …), and only when the caller passes `ctx` (without it rules 1-4 alone answer): these are also other vendors' tool names, so they cannot be judged on any server (GitHub / GitLab / Neon / Sentry /
//     Linear tools stay untouched). The real Supabase MCP server configured under another name is found from the ACTIVE session's MCP configuration first (mcp-servers.mjs: this session's account file, local and
//     project layers; an entry that points at Supabase's endpoint or package) ('config'). The configuration only adds recognition, it never vouches a server as non-Supabase: the hook cannot see servers bound at launch (`--mcp-config`, managed files), so
//     in every other case (an entry for another vendor, an unreadable layer, an expanded launcher, a plugin or claude.ai connector, an unset CLAUDE_PROJECT_DIR) the call is judged by its INPUT: it has only the fields Supabase's
//     schema has for that tool, and all those a mode of it requires ('shape'). The guard's standing rule is that what it cannot identify is refused: a wrong allow can merge migrations into production or pause the live app.
// Limits: a deliberately disguised server (a wrapper script with no Supabase marker, renamed parameters) is out of the threat model; the shape check is evidence, not proof (the schemas strip unknown keys); a vendor tool with a
// Supabase-identical input on a server the configuration does not show to be Supabase is over-denied (the hint says how the call was recognised); a registered alias with a broken registry and tools outside the write list is #584; a server from `--mcp-config` / `--strict-mcp-config` or a managed MCP file is judged by its input only when no scanned entry of that name is Supabase (otherwise by that entry), and a same-named Supabase entry in any scanned layer makes a vendor server of that name be judged as Supabase (rename one entry).
const SUPABASE_ONLY_NAMES = ['apply_migration', 'execute_sql', 'deploy_edge_function', 'create_edge_function_secret'];
// Rule 5d: the input keys of each generic write tool. `keys` = every key the tool's schema has; `modes` = the required keys of the account-scoped call and of the project-scoped one (`--project-ref`: project_id removed;
// null = the tool is not exposed project-scoped). Source: supabase-community/supabase-mcp (now supabase/mcp) main at 03afe8e7a021 (2026-11-23), npm @supabase/mcp-server-supabase 0.19.0, packages/mcp-server-supabase/src/
// tools/{branching,account,notebook}-tools.ts. RE-CHECK these tables against the source when that package is bumped (a new optional key makes a real call fail the key-set test on an unidentified server).
const GENERIC_SIGNATURES = {
  create_branch: { keys: ['project_id', 'name', 'confirm_cost_id'], modes: [['project_id'], []] },
  delete_branch: { keys: ['branch_id'], modes: [['branch_id']] },
  merge_branch: { keys: ['branch_id'], modes: [['branch_id']] },
  rebase_branch: { keys: ['branch_id'], modes: [['branch_id']] },
  reset_branch: { keys: ['branch_id', 'migration_version'], modes: [['branch_id']] },
  create_project: { keys: ['name', 'region', 'organization_id', 'confirm_cost_id'], modes: [['name', 'region', 'organization_id']] },
  pause_project: { keys: ['project_id'], modes: [['project_id']] },
  restore_project: { keys: ['project_id'], modes: [['project_id']] },
  run_notebook: { keys: ['project_id', 'notebook_id', 'cells', 'expected_updated_at'], modes: [['project_id', 'notebook_id', 'expected_updated_at'], ['notebook_id', 'expected_updated_at']] },
  create_notebook: { keys: ['project_id', 'name', 'content', 'description'], modes: [['project_id', 'name', 'content'], ['name', 'content']] },
  delete_notebook: { keys: ['project_id', 'notebook_id'], modes: [['project_id', 'notebook_id'], ['notebook_id']] },
};
const shapeMatches = (name, ti) => {
  const sig = Object.hasOwn(GENERIC_SIGNATURES, name) ? GENERIC_SIGNATURES[name] : null;
  if (!sig || ti === null || typeof ti !== 'object' || Array.isArray(ti)) return false;
  const own = Object.keys(ti);
  return own.every((k) => sig.keys.includes(k)) && sig.modes.some((req) => req.every((k) => own.includes(k)));
};
// -> 'name' | 'only-name' | 'registry' | 'registry-broken' | 'config' | 'shape' | null. `state`: the owner's db-refs registry; `ctx` ({ home, env }) enables rule 5 (nothing is read without it, or before rules 1-3 have declined).
export function supabaseMatch(tool, state, ti, ctx) {
  if (typeof tool !== 'string' || !tool.startsWith('mcp__')) return null;
  const seg = serverSegment(tool);
  const name = lastSegment(tool);
  if (/supabase/i.test(seg)) return 'name';
  if (SUPABASE_ONLY_NAMES.includes(name)) return 'only-name';
  if ((state?.servers ?? []).includes(seg)) return 'registry';
  if (state?.ok === false && SUPABASE_WRITE_NAMES.includes(name)) return 'registry-broken';
  if (!ctx || !Object.hasOwn(GENERIC_SIGNATURES, name)) return null;
  const found = activeBinding(seg, ctx).layers;
  if (found.some((l) => l.state === 'found' && identify(l.entry) === 'supabase')) return 'config';
  return shapeMatches(name, ti) ? 'shape' : null;
}
export const isSupabaseTool = (tool, state, ti, ctx) => !!supabaseMatch(tool, state, ti, ctx);

// The most screen rows of block the progress-note fallback accepts on the dialog alone: a dialog taller than a terminal screen may clip, and the owner must have read every line of the SQL (a longer block needs
// the reply text or the typed go). Rows, not newlines (R2-B1: one 4000-character line is 50 rows in an 80-column terminal). A deliberate UPPER bound, whichever way the dialog wraps: each line counts the larger of
// its hard-wrap rows and its greedy word-wrap rows (R3-F1), and a character outside printable ASCII counts 2 columns (wide glyphs, R3-B1), a tab 8; every whitespace column counts (R4-B2).
export const PROGRESS_NOTE_BLOCK_MAX_ROWS = 40;
const PROGRESS_NOTE_COLUMNS = 80;
const colsOf = (s) => { let n = 0; for (const ch of s) n += ch === '\t' ? 8 : ch >= ' ' && ch <= '~' ? 1 : 2; return n; };
// R4: a 2-column glyph cannot straddle the last column, so where a line is split mid-token a row holds only W - 1 columns once the line has one (R4-B1). The word-wrap pass walks tokens made of a run of
// whitespace plus the word after it, so leading, repeated, trailing and tab whitespace all count and travel with their word to the next row (R4-B2); a token wider than a row is split hard.
const rowsOfLine = (line) => {
  const W = PROGRESS_NOTE_COLUMNS;
  const wide = [...line].some((ch) => ch !== '\t' && (ch < ' ' || ch > '~'));
  const hardWidth = wide ? W - 1 : W;
  const hard = Math.ceil(Math.max(1, colsOf(line)) / hardWidth);
  // Two greedy models, the larger counts: the whitespace run travels with its word (a wrapper that keeps indentation at the start of the next row), or it stays on the row it ends and only the word moves.
  const walk = (tokens) => {
    let rows = 1;
    let col = 0;
    for (const token of tokens) {
      const w = colsOf(token);
      if (col > 0 && col + w > W) { rows += 1; col = 0; }
      if (w > W) { const parts = Math.ceil(w / hardWidth); rows += parts - 1; col = w - (parts - 1) * hardWidth; } else col += w;
    }
    return rows;
  };
  // (R5-B1: and a third model that breaks only at ordinary spaces, so a Unicode space is never a break there)
  return Math.max(hard, walk(line.match(/\s*\S+|\s+/gu) ?? []), walk(line.match(/\s+|\S+/gu) ?? []), walk(line.match(/ *[^ ]+| +/gu) ?? []));
};
const ODD_SPACE = /(?![ \n])[\s\p{Z}\p{Cc}\p{Cf}]/u;
export const renderedRows = (text) => {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.reduce((n, l) => n + rowsOfLine(l), 0);
};
const deny = (reason) => ({ decision: 'deny', reason: `${PREFIX} ${reason}`, rule: ruleAt(deny) });
const allow = () => ({ decision: 'allow', reason: '' });
const plain = (t) => String(t ?? '').replace(/\r\n/g, '\n').trim();

// ---- the claim ----------------------------------------------------------------------------------------------------------------------
// The go's consumed marker and the attempt history are written by live-db-auto.mjs (claimGoMarker, claimNext): exclusive create, durable before they answer.

// -> { status: 'claimed'|'none'|'spent'|'unverified'|'expired'|'error'|'no-time', reason }
// `transcript` (optional, #1190): `{ mode: 'session-main', sessionId }` is the `pipeline live-db apply` command's binding (it runs in a Bash child, so there is no hook call to take a transcript from): a record counts only when its
// OWN transcript is the session's main one (`<sessionId>.jsonl`, no `subagents` segment), and everything is then verified from that transcript. Absent = the hook's rule: the record's transcript is exactly `transcriptPath`, the call's own.
// `leftMs` (optional): what is left of the hook's time budget. A migration go on a project whose owner switched auto-apply on (the registry entry's raw flag) also walks the attempt history:
// an attempt at this name or this exact SQL recorded after the go blocks it, and the claim creates the next generation of both keys (live-db-auto.mjs). Any other call is judged as before.
// the session's main transcript: a file named <session>.jsonl that is not a subagent's
const isMainTranscript = (file, sessionId) => typeof file === 'string' && file !== '' && !file.split(/[\\/]/).includes('subagents') && file.split(/[\\/]/).pop() === `${sessionId}.jsonl`;
// `links` (optional, R2-B3): only a record whose block link (repo, head, file) is one of these counts: the command has verified that GitHub serves the file at them.
export function claimLiveDbGo({ home, sessionId, transcriptPath, transcript, op, projectRef, name = null, sqlSha256, now = Date.now, io = {}, leftMs, links = null }) {
  if (typeof sessionId !== 'string' || sessionId === '') return { status: 'none', reason: 'the call carries no session id' };
  const mainOnly = transcript?.mode === 'session-main' && transcript.sessionId === sessionId;
  const flagged = op === 'migration' ? flaggedEntry(home, projectRef) : null;
  const noTime = { status: 'no-time', reason: 'not enough time was left to check the owner\'s go: try the call again' };
  // A click the owner has just made may still be a pending pointer (Claude Code 2.1.323 writes the answer to the transcript only after the PostToolUse hook returns): verify it now, before the read below.
  // `waiting`: a live-database click of this session that could not be settled yet.
  const settled = settlePendingClicks({ home, now, session: sessionId, leftMs });
  if (settled.problems.includes('no-time')) return noTime;
  const waiting = settled.outcomes.some((o) => (o.outcome === 'waiting' || o.outcome === 'retry') && readAsk(o.askId, { home }).ask?.kind === 'live-db');
  const records = liveDbRecords({ home, session: sessionId, now })
    .filter((r) => r.op === op && r.projectRef === projectRef && r.sqlSha256 === sqlSha256 && (op !== 'migration' || r.name === name) && (links === null || links.some((l) => l.repo === r.repo && l.head === r.head && l.file === r.file)))
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  // (#1942) a pending click settled just now and refused because the reply did not show the SQL: say how to recover
  if (records.length === 0 && settled.outcomes.some((o) => o.outcome === 'refused' && o.reason === 'sql-not-shown')) return { status: 'unverified', reason: 'the owner\'s click on the live-database dialog is not accepted: its question does not show the SQL and the reply right before it did not end with the full block, its SQL exactly as in the file (spaces at a line\'s end and line endings included); run live-db present again and paste its block as the last thing in the reply, right before showing the dialog' };
  if (records.length === 0 && waiting) return { status: 'unverified', reason: 'the owner\'s click on the live-database dialog is received but cannot be verified yet (Claude Code writes the answer to the transcript a moment later): try the call again in a moment, and if it is still refused ask the owner to type the go instead' };
  if (records.length === 0) return { status: 'none', reason: 'no go from the owner is recorded for this exact SQL, project and name in this session' };
  let first = null;
  let spent = false;
  for (const r of records) {
    const skip = (status, reason) => { first ??= { status, reason }; };
    // the transcript this record is judged against: the call's own (the hook), or, for the CLI binding, the record's own when it is the session's main one
    let tp = transcriptPath;
    if (transcript !== undefined) {
      if (!mainOnly) return { status: 'error', reason: 'an unknown transcript binding was given' };
      if (!isMainTranscript(r.transcript_path, sessionId)) { skip('unverified', 'the recorded go is not from this session\'s main transcript (a subagent\'s go, or another session\'s, cannot be used from the command line)'); continue; }
      tp = r.transcript_path;
    }
    let at;
    let goAt = null;
    let click = false;
    if (r.via === 'ask') {
      // The owner's click. clickProvenance re-reads the transcript: the question the dialog showed (its block re-passes verifyBlock in bindAnswer), the answer and the ask's own file must give exactly this
      // record, whose kind (live-db-go) only a live-db ask can bind. It is the same transcript as this call's, and the go's age runs from the answer's own time.
      click = true;
      if (clickProvenance(r, { home }) !== 'owner') { skip('unverified', 'the owner\'s click on the live-database dialog cannot be verified from the transcript: ask the owner to type the go instead'); continue; }
      if (r.transcript_path !== tp) { skip('unverified', 'the recorded click is from another transcript than this call\'s'); continue; }
      // R6-F1: as for the typed go, the owner must have been shown the whole block in the reply: the text right before the AskUserQuestion call ends with the block the dialog carries.
      let shown = replyBeforeToolUse(tp, r.ask.toolUseId);
      const asked = readAsk(r.ask.askId, { home });
      // (#1942 R1-B2) without the question it is unknown whether it showed the SQL, so no record is claimed on an unread one
      if (!asked.ok) { skip('unverified', 'the click\'s dialog cannot be read, so the question the owner saw is unknown'); continue; }
      const q = String(asked.ask?.dialog?.question ?? '');
      const cut = q.indexOf('\n\n');
      const body = cut >= 0 ? q.slice(cut + 2) : '';
      // #983: Claude Code sometimes records no text before the call, only a progress note (a `thinking` block). The owner then read the block in the dialog's own question (clickProvenance above proved the
      // transcript's question is the ask file's), so that question's block, rebuilt by the same verifyBlock, stands in for the reply. Only this case: any other refusal reason stays.
      if (shown.text === undefined && shown.progressNote === true) {
        if (cut >= 0) {
          const dv = verifyBlock(body, { home, io });
          // R1-B2: the body must BE the block (nothing before it); R1-F1: and short enough that the dialog shows it whole (longer ones need the reply text or the typed go)
          // R5-B1: and only plain spaces and newlines as whitespace or control characters (tabs, NBSP, other Unicode spaces, zero-width marks wrap in terminal-specific ways the row estimate cannot bound)
          shown = dv.ok && dv.leading === 0 && !ODD_SPACE.test(body) && renderedRows(body) <= PROGRESS_NOTE_BLOCK_MAX_ROWS ? { text: body } : { reason: `${shown.reason}; the dialog's own question is not a block of at most ${PROGRESS_NOTE_BLOCK_MAX_ROWS} screen rows (${PROGRESS_NOTE_COLUMNS} columns), with only plain spaces, and nothing else` };
        }
      }
      const sv = shown.text === undefined ? null : verifyBlock(shown.text, { home, io });
      const sf = sv?.fields;
      const short = isShortBlock(body);
      // (#1942) a short question shows no SQL: the reply's block must be the one it stands for (its statements line and summary included), not only bind the same go
      if (!sv?.ok || sf.op !== r.op || sf.ref !== r.projectRef || sf.sqlSha256 !== r.sqlSha256 || sf.head !== r.head || sf.file !== r.file || sf.repo !== r.repo || sf.name !== r.name || (short && (sv.inexactSql !== null || !shortFormMatches(body, sf)))) {
        skip('unverified', `the owner's click is not claimed: the reply right before the dialog does not end with the block the dialog carries (${shown.reason ?? sv.reason ?? (short ? sv.inexactSql : null) ?? 'a different block'}); run live-db present again and paste its block as the last thing in the reply, right before showing the dialog`);
        continue;
      }
      at = Date.parse(r.ts);
      // the go's time for the history rules is when its dialog was issued, never the answer: a dialog shown before an attempt and answered after it is not a later go
      const issued = flagged === null ? null : readAsk(r.ask.askId, { home });
      if (flagged !== null) {
        goAt = issued.ok ? Date.parse(issued.ask.issuedAt) : NaN;
        if (!Number.isFinite(goAt)) { skip('unverified', 'the click\'s dialog cannot be read, so its time is unknown'); continue; }
      }
    } else {
      if (typeof r.prompt_id !== 'string' || r.prompt_id === '') { skip('unverified', 'the recorded go has no prompt id, so it cannot be tied to the owner\'s prompt'); continue; }
      const found = promptEntryOf(r, { home });
      if (found.source !== 'owner' || !found.entry) { skip('unverified', `the recorded go's prompt is ${found.source === 'missing' ? 'not in a transcript the guard trusts' : 'not the owner\'s typed prompt'}`); continue; }
      const typed = parseGo(promptTextOf(found.entry));
      if (promptTextOf(found.entry) !== plain(r.prompt) || !typed || typed.op !== r.op || typed.arg !== (r.op === 'migration' ? r.name : r.sqlSha256.slice(0, 12))) { skip('unverified', 'the transcript entry of that prompt does not say what the record says'); continue; }
      if (r.transcript_path !== tp) { skip('unverified', 'the recorded go is from another transcript than this call\'s'); continue; }
      const before = replyBefore(tp, r.prompt_id);
      if (before.text === undefined) { skip('unverified', before.reason); continue; }
      const v = verifyBlock(before.text, { home, io });
      const f = v.fields;
      if (!v.ok || f.op !== r.op || f.ref !== r.projectRef || f.sqlSha256 !== r.sqlSha256 || f.head !== r.head || f.file !== r.file || f.repo !== r.repo || f.name !== r.name) { skip('unverified', `the block the owner was shown before that go does not match the record${v.ok ? '' : ` (${v.reason})`}`); continue; }
      at = Date.parse(found.entry.timestamp);
      goAt = at;
    }
    const age = now() - at;
    if (!Number.isFinite(age) || age > LIVE_DB_MAX_AGE_MS || age < -FUTURE_SKEW_MS) { skip('expired', `the owner's go is older than ${LIVE_DB_MAX_AGE_MS / 3600000} hours (or from the future)`); continue; }
    let seen = null;
    if (flagged !== null) {
      // (a) the attempt history of this name and this SQL; (b) a go older than the latest attempt, or stamped ahead of the clock, is not used (a retry needs a go given after the attempt)
      const h = history({ home, ref: projectRef, name, sqlSha256, leftMs, io });
      if (h.status === 'no-time') return noTime;
      if (h.status === 'error') return { status: 'error', reason: `the attempt history ${h.path} cannot be read (${h.reason}), so nothing is applied; the owner looks at it` };
      if (h.name.n > 0 || h.sql.n > 0) {
        const last = Math.max(h.name.at, h.sql.at);
        if (last >= goAt || goAt > now()) { skip('spent', `an attempt at this migration (this name or this exact SQL) was recorded at ${new Date(last).toISOString()}, after this go: check the live state read-only, then ask for a new go`); spent = true; continue; }
      }
      seen = h;
      // (b2) time for the claim itself, before the go is consumed
      if (typeof leftMs === 'function' && leftMs() < AUTO_MIN_CLAIM_MS) return noTime;
    }
    const m = claimGoMarker({ home, session: sessionId, promptId: click ? r.ask.clickId : r.prompt_id, click, op, projectRef, name, sqlSha256, now, io });
    if (m === 'spent') { spent = true; continue; }
    if (m !== 'claimed') return { status: 'error', reason: 'the go could not be marked as used (the folder is not a real directory, or a write failed), so nothing is applied' };
    let hist = seen;
    let label = flagged?.name;
    if (seen === null) {
      // read as unflagged: the owner may have switched auto-apply on, and an auto call claimed generations, between that read and this marker. Re-read the switch now that the marker is written (live-db-auto.mjs does the mirror image).
      const nowFlagged = op === 'migration' ? flaggedEntry(home, projectRef) : null;
      if (nowFlagged === null) return { status: 'claimed', reason: '' };
      // the marker is written: from here the go is used, so a denial says so (never "try again")
      const h = history({ home, ref: projectRef, name, sqlSha256, leftMs, io });
      if (h.status === 'no-time') return { status: 'error', reason: 'not enough time was left to re-check the attempt history after the go was marked as used, so nothing is applied; the go is used' };
      if (h.status === 'error') return { status: 'error', reason: `the attempt history ${h.path} cannot be read (${h.reason}), so nothing is applied; the go is used; the owner looks at it` };
      if (h.name.n > 0 || h.sql.n > 0) return { status: 'spent', reason: 'an attempt at this migration was recorded while this go was being claimed (auto-apply was switched on meanwhile): this go is used; check the live state read-only, then ask for a new go' };
      // nothing recorded yet: this go claims the generations now, so a later auto call (or another go) finds this attempt
      hist = h;
      label = nowFlagged.name;
    }
    const next = claimNext({ home, via: 'go', session: sessionId, now, facts: { ref: projectRef, sqlSha256, name, label, file: r.file ?? null, repo: r.repo ?? null, head: r.head ?? null }, seen: hist, leftMs, io });
    if (next.status === 'claimed') return { status: 'claimed', reason: '' };
    if (next.status === 'spent') return { status: 'spent', reason: 'another session attempted this migration meanwhile; this go is used' };
    return { status: 'error', reason: `the attempt could not be recorded (${next.reason}), so nothing is applied; the go is used` };
  }
  if (spent && first === null) return { status: 'spent', reason: 'that go was already used' };
  return first ?? { status: 'spent', reason: 'that go was already used' };
}

// The registry entry of `ref` when its RAW flag is on (even when two entries make auto ambiguous: the go-path history rules then still apply), else null.
function flaggedEntry(home, ref) {
  const state = readDbRefs(home);
  return state.ok ? state.refs.find((e) => e.ref === ref && e.autoMigrations === true) ?? null : null;
}

// The owner's go first, then (a project whose owner switched auto-apply on, a merged PR that added exactly these bytes) auto-apply: the ONE authorisation of a migration, shared by the hook's apply_migration decision
// and the `pipeline live-db apply` command (#1190), so the two cannot drift. A claimed go or auto attempt is spent here; the caller then applies exactly `query`.
// `server` / `carrier`: the hook's call came through an MCP server the owner trusts (`server`; re-checked under the registry lock); the command has no server, its target is the explicit project (`carrier: 'cli'`).
// `transcript`: see claimLiveDbGo. -> { allowed: true, via: 'go' | 'auto' } | { allowed: false, claim, autoNote }
export function authorizeMigration({ home, state, projectRef, name, query, sessionId, transcriptPath, transcript, server = null, carrier = 'mcp', now = Date.now, io, leftMs, env, links = null }) {
  // R1-B9: a file over 300 lines (or with a character a model cannot re-type, #1495) is shown to the owner as a summary with a link; only `live-db apply` checks that the link opens (GitHub serves this blob), so a go for such a file is never spent through apply_migration (auto-apply is unchanged)
  const c = carrier === 'mcp' && migrationLayout(query) === 'summary'
    ? { status: 'summary-mcp', reason: `this file is over 300 lines or holds characters a model cannot re-type, so the owner's block shows a link instead of its SQL, and apply_migration cannot check that the link opens: apply it with \`${CLI} live-db apply --project ${projectRef} --file supabase/migrations/<file>.sql\` in the PR's checkout (it checks the link first)` }
    : claimLiveDbGo({ home, sessionId, transcriptPath, transcript, op: 'migration', projectRef, name, sqlSha256: sha256Of(query), now, io, leftMs, links });
  if (c.status === 'claimed') return { allowed: true, via: 'go' };
  // the owner's go failed to apply: a migration of a project whose owner switched auto-apply on may still be applied with no go when a merged PR added exactly this file (live-db-auto.mjs). Not after an
  // error (the go was consumed or the history unreadable) or when time ran out: those deny as before.
  let autoNote = '';
  if (c.status !== 'error' && c.status !== 'no-time') {
    const auto = autoEntry(projectRef, state);
    if (auto.entry) {
      const a = autoApply({ home, entry: auto.entry, server, carrier, name, query, session: sessionId, now, leftMs, env, io });
      if (a.status === 'claimed') return { allowed: true, via: 'auto' };
      autoNote = ` Auto-apply did not apply: ${a.reason}.`;
    }
  }
  return { allowed: false, claim: c, autoNote };
}

// ---- the decision ---------------------------------------------------------------------------------------------------------------------

const presentHint = (op, ref) => (op === 'migration'
  ? `${CLI} live-db present --op migration --pr <N> --file supabase/migrations/<file>.sql --project ${ref} --summary "…"`
  : `${CLI} live-db present --op data --sql-file <file> --project ${ref} --summary "…"`);
const applyHint = (ref) => `${CLI} live-db apply --project ${ref} --file supabase/migrations/<file>.sql`;
// #741 (B2): an execute_sql query that does not hash to a go, but whose canonical form (what `present` hashes: BOM and trailing whitespace stripped) does hash to one of this session's, differs only by bytes the model added.
// Says which, with both byte counts. The hash comparison itself stays exact: this only explains the refusal. -> '' | a sentence.
// R1-B6/B8: only for this session (a missing id would read every session's records), and only for a query within the data limit plus slack (the whitespace search is quadratic on a long interior run, and this runs on every refusal).
function exactBytesHint(query, { home, sessionId, projectRef, now }) {
  if (typeof sessionId !== 'string' || sessionId === '' || query.length > DATA_MAX_CHARS + 1024) return '';
  const canon = canonicalDataSql(query.trimEnd());
  if (canon.problem || canon.sql === query) return '';
  const want = sha256Of(canon.sql);
  if (!liveDbRecords({ home, session: sessionId, now }).some((r) => r.op === 'data' && r.projectRef === projectRef && r.sqlSha256 === want)) return '';
  const bom = query.startsWith('\uFEFF');
  const rest = bom ? query.slice(1) : query;
  const tail = rest.slice(rest.trimEnd().length);
  const what = [bom ? 'a leading BOM' : null, tail === '\n' ? 'a final newline' : tail !== '' ? 'trailing whitespace' : null].filter(Boolean).join(' and ');
  return ` The query differs from the SQL the owner approved only by ${what} (${Buffer.byteLength(query, 'utf8')} bytes sent, ${Buffer.byteLength(canon.sql, 'utf8')} approved): pass \`sql\` exactly as \`live-db present\` printed it, with no BOM and no final newline. This refused call used no go; a go that was already used or has expired needs a new one.`;
}
const show = (query) => `sha256 ${sha256Of(query)} over ${Buffer.byteLength(query, 'utf8')} bytes`;

// -> { decision, reason }. `ctx`: { home, sessionId, transcriptPath, now, io, leftMs, env }. `leftMs` is what is left of the hook's time budget: the whole decision runs inside it (every git read under the go's
// verification, by any route, is clamped to it and is not started when nothing is left: unverified, a deny).
export function evaluateSupabaseMcp(tool, ti, ctx) {
  return withGitDeadline(ctx.leftMs, () => decide(tool, ti, ctx));
}

function decide(tool, ti, ctx) {
  const name = lastSegment(tool);
  if (SUPABASE_READ_NAMES.includes(name)) return allow();
  const home = ctx.home;
  const state = readDbRefs(home);
  if (!state.ok) return deny(`the owner's database registry (~/.claude/pipeline-state/db-refs.json) is ${state.reason}, so no Supabase write is allowed; the owner fixes it with \`pipeline db-refs …\` in their own terminal`);
  const seg = serverSegment(tool);
  const target = targetOf(ti?.project_id, state, seg);
  if (target.kind === 'unknown') return deny(`${name} has no well-formed project_id, so its target is unknown (treated as live and unbindable); use an account-scoped Supabase MCP server, or the owner applies it`);
  if (!target.trusted) return deny(`the MCP server "${seg}" is not one the owner trusts for Supabase; the owner adds it with \`pipeline db-refs server add ${seg}\` in their own terminal`);
  if (target.kind === 'dev') return allow();
  if (isDevRef(target.ref, state)) return deny(`${name} targets ${target.label} (${target.ref}), which the owner declared dev, but the MCP server "${seg}" is not one the owner listed for dev projects, so it counts as live and no go can be recorded for it; the owner lists the server with \`pipeline db-refs server add ${seg}\` in their own terminal`);
  const where = `${target.label} (${target.ref})`;
  const query = typeof ti?.query === 'string' ? ti.query : null;
  if (name === 'execute_sql' || name === 'apply_migration') {
    if (query === null) return deny(`${name} on ${where} has no query text to bind a go to`);
    if (name === 'execute_sql' && matchCatalogQuery(query)) return allow();
    const op = name === 'apply_migration' ? 'migration' : 'data';
    const migName = name === 'apply_migration' && typeof ti?.name === 'string' ? ti.name : null;
    if (op === 'migration' && migName === null) return deny(`apply_migration on ${where} has no name to bind a go to`);
    // #811: before any go is read or spent, and before auto-apply: a numbered name would be recorded under a generated timestamp version and break every later `db push`
    if (op === 'migration' && migrationVersionOf(migName, { stem: true }).kind === 'numbered') return deny(`apply_migration on ${where} is refused: ${numberedMigrationReason(`the name "${migName}"`)} No go is needed or used for it.`);
    const now = ctx.now ?? Date.now;
    let c;
    let autoNote = '';
    if (op === 'migration') {
      const z = authorizeMigration({ home, state, projectRef: target.ref, name: migName, query, sessionId: ctx.sessionId, transcriptPath: ctx.transcriptPath, server: seg, now, io: ctx.io, leftMs: ctx.leftMs, env: ctx.env });
      if (z.allowed) return allow();
      c = z.claim;
      autoNote = z.autoNote;
    } else {
      c = claimLiveDbGo({ home, sessionId: ctx.sessionId, transcriptPath: ctx.transcriptPath, op, projectRef: target.ref, name: migName, sqlSha256: sha256Of(query), now, io: ctx.io, leftMs: ctx.leftMs });
      if (c.status === 'claimed') return allow();
    }
    const exact = op === 'data' && c.status === 'none' ? exactBytesHint(query, { home, sessionId: ctx.sessionId, projectRef: target.ref, now }) : '';
    const lookup = name === 'execute_sql' ? ` If the SQL only reads (a SELECT, an EXPLAIN, a count), do not ask the owner: write it to a file and run \`supabase db query --read-only --remote=${target.ref} -f <file.sql>\` (a file, so the shell cannot change the SQL), which the guard allows. For a schema look-up use \`${CLI} live-db catalog <kind> …\` and pass its sql verbatim.` : '';
    const ask = `Run \`${presentHint(op, target.ref)} --ask\`, end the reply with its block, then call AskUserQuestion with its ask.questions verbatim (when ask is null, wait for the owner's typed go instead).${op === 'migration' ? ` After the go, apply the committed file with \`${applyHint(target.ref)}\` run in the PR's checkout (it applies the exact bytes of the file, so no SQL is retyped here and a long file needs no copy).` : ''}`;
    const after = c.status === 'spent' || c.status === 'error' ? ' A used go is never reused: check the live state read-only (list_migrations or a catalog query) before asking for a new one.' : '';
    return deny(`${name} on ${where} needs the owner's go for exactly this query (${show(query)}${op === 'migration' ? `, name ${migName}` : ''}): ${c.reason}.${exact}${autoNote}${lookup} ${ask}${after}`);
  }
  return deny(`${name} is not allowed on the live database ${where}; the owner does this in the dashboard`);
}


// ---- Task 5 (B1a): agent-run supabase CLI lines and Management API calls that can reach a non-local database ----
// findLiveDbCli(cmds, raw, state) -> reason | null (null = nothing to refuse). A line passes only when the line itself proves a LOCAL target (or the owner's `dev` project); everything the guard does
// not know is refused ("the owner runs it"). The psql family (psql, pg_dump…, usql, the pg utilities, PG* env) is judged by pgFamilyRefusal below (B1b).
//
// One SHAPE rule, no list of launchers (rounds 8-10 each found a new wrapper or an over-refusal in one). Per command, two readings are judged and a refusal from either wins: the parsed argv (the parser
// unwraps npx / timeout / xargs / sudo …) and the words as typed (`c.typed`, the parser's own words of the command: a quoted string, a substitution and a heredoc body stay one word, a comment is not a word).
// A supabase word (SB_WORD: the binary by any spelling) makes a CALL when it is word 0, or when it is later, the command that runs is not a data command (rg, git, find, cp, gh, make …: its supabase word is an operand), and a later
// non-flag word is a subcommand head or an expansion (`$SUB`, a substitution); `supabaseRefusal` then judges the words after it. So a doppler / op / direnv / mise / timeout / npx-dotenv wrapper is read without being named, and a directory or package name that merely ends in supabase (`npx eslint lib/supabase --fix`,
// `npm i supabase`) has no subcommand after it and is no call. A package manager's own install / look-up verb and a `--package` / `--filter` / `workspace` selector name the package without running it.
// xargs / parallel as the command that runs build the command from stdin: on a line that names supabase they are refused unless the command they name is plain data (`xargs wc -l`).
const OWNER_RUNS = 'the owner runs this; hand them the exact line';
const SB_WORD = /^(?:npm:|nixpkgs#)?supabase(?:-cli)?(?:@[^/\\]*)?$/;
const isSbWord = (w) => typeof w === 'string' && SB_WORD.test(commandName(w));
// subcommand prefixes (the words before the first flag): LOCAL_ONLY lines pass with no target flag or with `--local`; REMOTE_CAPABLE ones only with a local or `dev` target proof
const LOCAL_ONLY = [['start'], ['stop'], ['status'], ['init'], ['link'], ['unlink'], ['login'], ['logout'], ['db', 'reset'], ['db', 'diff'], ['db', 'lint'], ['migration', 'new'], ['migration', 'list'], ['migration', 'up'], ['test', 'db'], ['functions', 'serve'], ['functions', 'new'], ['projects', 'list'], ['orgs', 'list'], ['help'], ['db', 'start'], ['test', 'new'], ['gen', 'signing-key'], ['gen', 'bearer-jwt'], ['services'], ['completion']];
const REMOTE_CAPABLE = [['db', 'push'], ['db', 'pull'], ['db', 'dump'], ['migration', 'repair'], ['migration', 'squash'], ['migration', 'fetch'], ['functions', 'deploy'], ['functions', 'delete'], ['functions', 'download'], ['secrets'], ['storage'], ['branches'], ['config', 'push'], ['postgres-config'], ['sso'], ['domains'], ['vanity-subdomains'], ['ssl-enforcement'], ['inspect', 'db'], ['gen', 'types'], ['seed', 'buckets'], ['backups'], ['encryption'], ['snippets'], ['db', 'query'], ['db', 'advisors'], ['db', 'schema'], ['migration', 'down'], ['inspect', 'report'], ['functions', 'list'], ['logs'], ['pull'], ['notebooks'], ['projects'], ['orgs'], ['bootstrap'], ['telemetry'], ['whoami']];
// package managers: their non-run verbs only name the package (`npm install supabase`); `command -v` needs no entry (nothing follows the word)
const PM_HEADS = new Set(['pnpm', 'yarn', 'npm', 'bun', 'corepack']);
const NON_RUN_VERBS = new Set(['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'upgrade', 'ls', 'list', 'why', 'view', 'info', 'outdated']);
// the options a manager takes before its verb, per manager (arity differs); any other option before the verb ends the exemption
const PM_SKIP = {
  npm: { bool: ['-g', '--global', '-D', '--save-dev', '-E', '--save-exact', '-O', '--save-optional', '-s', '--silent'], val: ['--prefix', '--workspace', '-w'] },
  pnpm: { bool: ['-g', '--global', '-D', '--save-dev', '-E', '--save-exact', '-O', '--save-optional', '-r', '--recursive', '-s', '--silent', '-w', '--workspace-root'], val: ['--filter', '-F', '-C', '--dir'] },
  yarn: { bool: [], val: ['--cwd'], workspace: true },
};
const startsWith = (tokens, prefix) => prefix.every((w, i) => tokens[i] === w);
const BOOL_FLAGS = new Set(['yes', 'debug', 'help', 'experimental', 'include-all', 'include-roles', 'include-seed', 'data-only', 'role-only', 'use-copy', 'keep-comments', 'no-verify-jwt', 'use-api', 'use-docker', 'legacy-bundle', 'prune', 'no-seed', 'use-migra', 'use-pgadmin', 'use-pg-schema', 'no-backup', 'read-only', 'skip-vault', 'with-migration-history', 'force', 'wizard', 'skip-pooler']);
const NON_LITERAL = /[\s$`*?[\]{}()~\\<>|;&'"!#]/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// a literal postgres URI whose host (after WHATWG parsing) is exactly localhost / 127.0.0.1 / ::1, with no query string but one `sslmode=<letters/->` (any other parameter, libpq's host= / hostaddr= / service= / options=, can move the host)
const SSLMODE_ONLY = /\?sslmode=[a-z-]+$/;
export function localDbUrl(v) {
  const bare = v.replace(SSLMODE_ONLY, '');
  if (bare.includes('?') || (bare.match(/@/g) ?? []).length > 1) return false;
  let u;
  try { u = new URL(bare); } catch { return false; }
  return (u.protocol === 'postgresql:' || u.protocol === 'postgres:') && LOCAL_HOSTS.has(u.hostname) && u.search === '' && u.hash === '';
}

// commands that only read or print their arguments: a Management API hostname mentioned on a line made of these alone (a search, an echo) makes no request
const NO_REQUEST = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'echo', 'printf', 'cat', 'head', 'tail', 'wc', 'ls', 'cd', 'pwd', 'cut', 'tr', 'sort', 'true', 'false', ':', 'test', '[']);
const NO_REQUEST_GIT = new Set(['grep', 'log', 'diff', 'show', 'blame', 'status', 'ls-files', 'shortlog', 'rev-list', 'describe']);
// (a bare command word only: `/tmp/x/rg` and `./rg` are scripts that may be named anything; and a line that writes a file, `echo '…' > run.sh`, is not a mention that goes nowhere)
const WRITE_OPS = new Set(['>', '>>', '>|', '>&', '&>', '&>>', '<>']);
const writesFile = (c) => (c.redirects ?? []).some((r) => WRITE_OPS.has(r.op) && r.target !== '/dev/null' && !/^&(?:\d+|-)$/.test(r.target ?? ''));
// a search or git read that runs a program (rg --pre, ack/ag --pager, git --ext-diff / --textconv / --output / -o / -O / --open-files-in-pager) or that runs under an env assignment (GIT_EXTERNAL_DIFF, PAGER…) can make a request
// (git takes any unambiguous abbreviation of a long option, so a two-letter prefix of one is refused too)
// (`--output` / `--output-directory` / `-o` only WRITE a file or format output: they stay in runsProgram so a file-writing line is no no-request mention, but gitRunsProgram leaves them out, #1309 #1300)
const PROGRAM_OPTION_GIT = ['ext-diff', 'textconv', 'open-files-in-pager'];
const WRITE_OPTION_GIT = ['output', 'output-directory'];
const gitOptionIn = (args, longs, short) => args.some((a) => (a.startsWith('--') ? a.length > 3 && longs.some((o) => o.startsWith(a.slice(2).split('=')[0])) : short.test(a)));
// the git options that RUN a program (a diff driver, a textconv filter, a pager): the only ones that make a git read a runner for the files-policy names-only checks
export const gitRunsProgram = (argv) => gitOptionIn(argv.slice(1), PROGRAM_OPTION_GIT, /^-[A-Za-z0-9]*O/);
// (an option that makes git write a file: `--output` / `--output-directory` / `-o`)
export const gitWritesOutput = (argv) => gitOptionIn(argv.slice(1), WRITE_OPTION_GIT, /^-[A-Za-z0-9]*o/);
export const runsProgram = (c) => {
  const n = commandName(c.argv[0]);
  const args = c.argv.slice(1);
  if (n === 'rg') return args.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a));
  // (ack's Getopt::Long and ag's getopt_long take unique prefixes, and ack also `-pager` and `+pager`: every spelling of p…pager is refused, `-p` too)
  if (n === 'ack' || n === 'ag') return args.some((a) => /^(?:--|-|\+)p(?:a(?:g(?:er?)?)?)?(?:=|$)/.test(a));
  // (sort writes with -o / --output and runs --compress-program; a cluster holding o is refused too)
  if (n === 'sort') return args.some((a) => (a.startsWith('--') ? a.length > 2 && ['output', 'compress-program'].some((o) => o.startsWith(a.slice(2).split('=')[0])) : /^-[A-Za-z0-9]*o/.test(a)));
  // (`git grep -o` is --only-matching: it prints, never writes, so a grep for the hostname stays a no-request line, R1-B2; `--output` and every other subcommand's `-o` still count)
  if (n === 'git') return gitRunsProgram(c.argv) || (gitReadSub(c.argv) === 'grep' ? gitOptionIn(args, WRITE_OPTION_GIT, /(?!)/) : gitWritesOutput(c.argv));
  return false;
};
// the git subcommand after the global options that only move or quiet it (`-C dir`, `--no-pager`); `-c`, `--exec-path`, `--config-env` and any other option stay unread (null: not a read)
export const gitReadSub = (argv) => {
  let i = 1;
  while (argv[i] === '--no-pager' || argv[i] === '-C') i += argv[i] === '-C' ? 2 : 1;
  return argv[i];
};
const makesNoRequest = (c) => {
  if (c.argv[0].includes('/') || writesFile(c) || stdinFed(c) || Object.keys(c.env ?? {}).length || runsProgram(c)) return false;
  const n = commandName(c.argv[0]);
  return NO_REQUEST.has(n) || (n === 'git' && NO_REQUEST_GIT.has(gitReadSub(c.argv)));
};

// the first words of every supabase subcommand and alias (`supabase --help` of CLI 2.122; re-check on a CLI update), plus those the tables below do not carry
const SUB_HEADS = new Set([...[...LOCAL_ONLY, ...REMOTE_CAPABLE].map((p) => p[0]), 'migrations', 'experimental', 'issue', 'feedback']);
const isSubcommandHead = (w) => SUB_HEADS.has(w) || /^network-/.test(w);
// the longest head a glob word could stand for, the `network-*` family by its real names (`supabase --help` of CLI 2.122; `network-restrictions` is the longest, 20): a pattern that must consume more characters than that is no head
const GLOB_HEAD_MAX = Math.max(...[...SUB_HEADS, 'network-bans', 'network-restrictions'].map((h) => h.length));
// B7: a supabase TOKEN in a line's text = `supabase` (optionally `npm:` / `nixpkgs#` before, `-cli` / `@version` / .exe .cmd .bat after) as the LAST path component of a word: not followed by `/ . _ -` or a word character
// (`supabase/migrations/x.sql`, `SUPABASE_URL`, `supabase.from(`, `supabase.com`, `@supabase/supabase-js` are not tokens; `supabase`, `./node_modules/.bin/supabase`, `'supabase db push'` are)
const SB_TOKEN_SRC = String.raw`(?<![\w.@-])(?:npm:|nixpkgs#)?supabase(?:-cli)?(?:@[^/\\\s'"]*)?(?:\.(?:exe|cmd|bat))?(?![\w/.\-_])`;
const SB_TOKEN = new RegExp(SB_TOKEN_SRC, 'i');
// The gate that decides whether a quoted command string is read again as a command line, a simple fail-closed rule (owner 2026-11-20; rounds 3 and 4 tried a word walk to spare prose and each found new holes):
// normalise the text in one pass, then say yes when ANY word after the first supabase token is a subcommand head or could become one (an expansion, a backtick, a brace, a glob).
// Normalising: every backslash-newline pair is deleted (the shell joins the lines), then every quote and backslash character; ( ) < > & | ; } become spaces, and a $ ` { becomes a space that also marks the word after it as a possible head.
// So no redirect, substitution, separator or quote shape can hide the head from the gate.
// One narrow prose rule (R3-F3, owner 2026-11-20), read on the RAW text before normalising: a token followed only by spaces or tabs and then a word of letters that is no head (`Supabase must be running`, `supabase stack failed to start`) is prose, not a call.
// A special character between the token and the word (`<<< y`, `"db"`, a backslash-newline, `2>&1`) or a later token makes it a call again; `supabase y db push` is harmless prose-shaped input (the CLI rejects the unknown command `y`).
// The reparse still judges: reparsedRefusal only refuses when a parsed command really starts with the binary. Linear: one regex pass, one split, one scan; never a regex over flag shapes (those backtracked, #688).
const MARK = '\x02';
const possibleHead = (w) => {
  const head = /^[a-z][a-z0-9-]*(?![\w-])/i.exec(w)?.[0].toLowerCase();
  return Boolean(head && isSubcommandHead(head)) || w.includes(MARK) || globMatchesHead(w);
};
// the prose rule's tail is tested apart from the token (R5-F2): a lookahead appended to SB_TOKEN made its greedy `@...` tail backtrack through the whole word at every token start, quadratic on `;supabase@;supabase@...`
const SB_TOKEN_ALL = new RegExp(SB_TOKEN_SRC, 'gi');
const PROSE_TAIL = /[ \t]+([A-Za-z]+)(?!\S)/y;
function sbTokenHead(text) {
  const words = text
    .replace(SB_TOKEN_ALL, (token, offset) => {
      PROSE_TAIL.lastIndex = offset + token.length;
      const word = PROSE_TAIL.exec(text)?.[1];
      return word !== undefined && !possibleHead(word) ? '\x03' : token;
    })
    .replace(/\\\n/g, '')
    .replace(/['"\\]/g, '')
    .replace(/[$`{]/g, ' ' + MARK)
    .replace(/[}()<>&|;]/g, ' ')
    .split(/\s+/);
  const first = words.findIndex((w) => SB_TOKEN.test(w));
  return first >= 0 && words.slice(first + 1).some(possibleHead);
}
// B8: a word with glob characters (`d?`, `*`, `[d]b`) may become a subcommand head, a simple fail-closed rule (owner 2026-11-20: rounds 5 to 7 each found a hole in a glob-to-regex translator, so no pattern is matched at all).
// A glob word is a possible head unless it must consume more characters than the longest head, so every short glob is refused (`'src/**/*.ts'`, `httpx[http2]` too: a false refusal costs "the owner runs it") and a long path, URL or SQL operand stays allowed (R6-F1).
// Whitespace is not a reason to skip a word: `[' 'd]b` is one glob word that can name a file `db`.
// Linear in the word, no backtracking (R5-F1, R6-F2); supabaseCalls and findLiveDbCli judge each word and the line once (R7-F1).
function globMatchesHead(w) {
  if (!/[*?[]/.test(w)) return false;
  // `need` is a STRICT LOWER BOUND on the characters the pattern consumes, so it never overestimates and no head can hide behind it:
  // a backslash is dropped (an escaped character counts once at most), a `*` counts 0 (it may match nothing), everything between the first `[` and the last `]` counts 1
  // (that region is at least one bracket class; POSIX classes, a leading `]` and nested brackets are never parsed), and every other character, `?` included, counts 1.
  w = w.replace(/\\/g, '');
  const open = w.indexOf('[');
  const close = w.lastIndexOf(']');
  if (open >= 0 && close > open) w = `${w.slice(0, open)}x${w.slice(close + 1)}`;
  return w.replace(/\*/g, '').length <= GLOB_HEAD_MAX;
}
// an expansion after the supabase word (`supabase $SUB`, `supabase "$@"`) can become a subcommand; a glob (`'src/**/*.ts'`, `'httpx[http2]'`) is a file or package pattern
const NON_LITERAL_WORD = /[$`]/;
const nonLiteralHead = (words) => words.length > 0 && NON_LITERAL_WORD.test(commandName(words[0]));
// commands whose operands are data (a pattern, a path, a package, a message), not a program: a supabase word after one is a name, never the binary (git / make / gh can start a program only through an option or a word the line quotes, which stays one word)
// (`sed` stays here as a plain-data program behind xargs, but is NOT a data command as an operand head: its `e` command / `s///e` flag run programs, see buildsProgram)
const STDIN_DATA = ['grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'wc', 'ls', 'cut', 'tr', 'uniq', 'sed', 'cp', 'mv', 'rm', 'mkdir', 'touch', 'diff', 'echo', 'printf', 'which', 'pip', 'pip3', 'basename', 'dirname', 'realpath', 'stat', 'file', 'du'];
const DATA_COMMANDS = new Set([...STDIN_DATA.filter((n) => n !== 'sed'), 'rg', 'ag', 'ack', 'gh', 'find', 'make', 'sort', 'cd', 'pwd']);
// git is data only for a subcommand that cannot run a command word (bisect run, rebase -x, submodule foreach, an alias or an unknown one can)
const GIT_DATA_SUBS = new Set(['add', 'apply', 'blame', 'branch', 'checkout', 'cherry-pick', 'clone', 'commit', 'config', 'describe', 'diff', 'fetch', 'grep', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge', 'merge-base', 'mv', 'notes', 'pull', 'push', 'remote', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'shortlog', 'show', 'show-ref', 'stash', 'status', 'switch', 'tag', 'worktree']);
const GIT_BOOL_GLOBALS = new Set(['--no-pager', '-P', '--bare', '--no-optional-locks', '--literal-pathspecs']);
function gitSub(words) {
  for (let i = 1; i < words.length; i += 1) {
    const w = words[i];
    if (GIT_BOOL_GLOBALS.has(w)) continue;
    if (w === '-C' || w === '-c' || w === '--git-dir' || w === '--work-tree') { i += 1; continue; }
    if (/^--(?:git-dir|work-tree)=/.test(w)) continue;
    return w.startsWith('-') ? null : w;
  }
  return null;
}
// the command that RUNS (word 0 of one reading) is a data command: its supabase words are operands
const isDataWords = (words) => {
  const n = commandName(words[0]);
  return n === 'git' ? GIT_DATA_SUBS.has(gitSub(words)) : DATA_COMMANDS.has(n);
};
const typedWords = (c) => (Array.isArray(c.typed) ? c.typed : c.argv);
const nearestHead = (words, i, heads) => { let j = i - 1; while (j >= 0 && !heads.has(commandName(words[j]))) j -= 1; return j; };

// words[i] sits right after a manager's own verb (`npm install supabase`, `pnpm --filter web add supabase`): the nearest manager head, then only that manager's listed options, then a non-run verb
function pmNonRun(words, i) {
  const j = nearestHead(words, i, PM_HEADS);
  if (j < 0) return false;
  const rules = PM_SKIP[commandName(words[j])];
  let k = j + 1;
  while (rules && k < i) {
    const w = words[k];
    if (rules.bool.includes(w)) k += 1;
    else if (rules.val.includes(w)) k += 2;
    else if (rules.val.some((o) => o.startsWith('--') && w.startsWith(`${o}=`))) k += 1;
    else if (rules.workspace && w === 'workspace') k += 2;
    else break;
  }
  return k < i && NON_RUN_VERBS.has(words[k]);
}

// words[i] is the value of a selector, not the executable: `--package X` / `-p X` of a runner (only before its first non-option word), `--filter X` / `-F X` (pnpm), `--workspace X` (npm), `workspace X` (yarn)
const RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
function isSelector(words, i) {
  const j = nearestHead(words, i, new Set([...RUNNERS, ...PM_HEADS]));
  if (j < 0) return false;
  const head = commandName(words[j]);
  const prev = words[i - 1];
  // (a directory option's value is no executable either: `npm --prefix supabase test`, `pnpm -C supabase test`)
  if ((head === 'pnpm' && ['--filter', '-F', '-C', '--dir'].includes(prev)) || (head === 'npm' && ['--workspace', '-w', '--prefix'].includes(prev)) || (head === 'yarn' && ['workspace', '--cwd'].includes(prev))) return true;
  if (!RUNNERS.has(head) && !(PM_HEADS.has(head) && ['exec', 'dlx', 'x'].includes(words[j + 1]))) return false;
  for (let k = RUNNERS.has(head) ? j + 1 : j + 2; k < i;) {
    const w = words[k];
    if (!w.startsWith('-') || w === '--') return false;
    if (w === '-p' || w === '--package') { if (k + 1 === i) return true; k += 2; } else k += 1;
  }
  return false;
}

// every supabase call among the words -> [{ rest }] (the words after the supabase word, for supabaseRefusal). `data`: the command that runs is a data command, so a later supabase word is an operand
function supabaseCalls(words, data) {
  const calls = [];
  // R7-F1: each word is judged for "could be a head" once, then a suffix-any answers every supabase word (one scan per command, not one per supabase word)
  let headFrom = null; // headFrom[i]: some word at index >= i could be a subcommand head
  const anyHeadAfter = (i) => {
    if (!headFrom) {
      headFrom = new Array(words.length + 1).fill(false);
      for (let k = words.length - 1; k >= 0; k -= 1) {
        const x = words[k];
        headFrom[k] = headFrom[k + 1] || (!x.startsWith('-') && (isSubcommandHead(x) || NON_LITERAL_WORD.test(x) || globMatchesHead(x)));
      }
    }
    return headFrom[i + 1];
  };
  words.forEach((w, i) => {
    if (!isSbWord(w)) return;
    const rest = words.slice(i + 1);
    if (i === 0) { calls.push({ rest }); return; }
    if (data || isSelector(words, i) || pmNonRun(words, i)) return;
    if (anyHeadAfter(i)) calls.push({ rest });
  });
  return calls;
}

// xargs / parallel is the command that runs (the parser's `fan`): it builds the command from stdin text the line does not show. As an operand (`rg -n parallel supabase`) it is just a word
const stdinFed = (c) => c.fan === true;
// ... and what it builds can be the binary or a launcher of it unless the command it names is plain data (`xargs wc -l`; none named, or a search that can run a program from its options, is not)
// (B2: `sed` runs programs with its `e` command, so it is plain data here only while the line shows no supabase token followed by a subcommand head)
// (`lineHead` is a function that reads the line once: it is asked per command, and a line of hundreds of `xargs sed` commands must not scan its text each time, R7-F1)
const buildsProgram = (c, lineHead) => {
  const n = commandName(c.argv[0]);
  return n === 'sed' ? lineHead() : !STDIN_DATA.includes(n);
};

// the global flags (every subcommand accepts them, CLI 3.1 `GLOBAL FLAGS`; 2.x has the same set minus the 3.x-only ones, which 2.x rejects itself): one that takes a value (two-word or `=` form) and the booleans
const GLOBAL_VALUE = new Set(['--workdir', '--profile', '--network-id', '--dns-resolver', '--output', '-o', '--output-format', '--log-level', '--agent', '--completions']);
const GLOBAL_BOOL = new Set(['--debug', '--experimental', '--yes', '--wizard']);
// words after the supabase word -> { rest: the words after the leading global flags, error }
function skipGlobals(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (GLOBAL_BOOL.has(w)) { i += 1; continue; }
    if (GLOBAL_VALUE.has(w)) {
      if (words[i + 1] === undefined) return { rest: words, error: `\`${w}\` has no value` };
      i += 2;
      continue;
    }
    if (/^--[a-z-]+=/.test(w) && GLOBAL_VALUE.has(w.slice(0, w.indexOf('=')))) { i += 1; continue; }
    break;
  }
  return { rest: words.slice(i), error: null };
}

function supabaseRefusal(words, state) {
  const skipped = skipGlobals(words);
  if (skipped.error) return skipped.error;
  const rest = skipped.rest;
  const first = rest[0];
  if (first === undefined) return null; // bare `supabase` (or only global flags) prints help
  const sub = [];
  for (const w of rest) { if (w.startsWith('-')) break; sub.push(w); }
  // a real `--help` / `-h` (before a `--`, not the value of an option that may take the next word) only prints help
  let ended = false;
  let takesNext = false;
  for (const w of rest.slice(sub.length)) {
    if (w === '--') { ended = true; continue; }
    const isValue = takesNext;
    takesNext = false;
    if (!ended && !isValue && (w === '--help' || w === '-h')) return null;
    const m = /^--([a-z-]+)(=.*)?$/s.exec(w);
    if (w.startsWith('-') && !w.includes('=') && !(m && (BOOL_FLAGS.has(m[1]) || ['local', 'linked', 'dry-run', 'remote'].includes(m[1])))) takesNext = true;
  }
  if (!sub.length) return ['--version', '--help', '-h', '-v'].includes(first) ? null : `\`supabase ${first}\` leads with a flag, which is not a shape the guard knows`;
  const local = LOCAL_ONLY.some((p) => startsWith(sub, p));
  const remote = REMOTE_CAPABLE.some((p) => startsWith(sub, p)) || /^network-/.test(sub[0]);
  if (!local && !remote) return `\`supabase ${sub.join(' ')}\` is not a subcommand the guard knows`;
  // flag hygiene: each target flag once, in one form, with a literal value
  // `--local` / `--dry-run` / `--db-url` / `--project-ref` / `--read-only` prove what they say only when they are real flags: before a `--`, and not the value of another option (an option the guard does not know may take the next word as its value)
  // `--remote` takes an OPTIONAL value (3.1): `--remote=<ref|branch|url>` is a target like `--db-url`; a bare `--remote` is the linked project (`--remote X` leaves X a positional)
  const seen = { 'db-url': [], 'project-ref': [], linked: [], local: [], 'dry-run': [], remote: [], 'read-only': [] };
  const real = { local: 0, 'dry-run': 0, 'db-url': 0, 'project-ref': 0, remote: 0, 'read-only': 0 };
  let terminated = false;
  let swallowed = false;
  for (let i = sub.length; i < rest.length; i += 1) {
    const w = rest[i];
    if (w === '--') { terminated = true; continue; }
    const isValue = swallowed;
    swallowed = false;
    const m = /^--([a-z-]+)(=(.*))?$/s.exec(w);
    if (!m || !(m[1] in seen)) {
      if (w.startsWith('-') && !w.includes('=') && !(m && BOOL_FLAGS.has(m[1]))) swallowed = true;
      continue;
    }
    if (m[1] === 'remote') {
      seen.remote.push(m[2] === undefined ? true : m[3]);
      if (!terminated && !isValue) real.remote += 1;
      continue;
    }
    if (m[1] === 'linked' || m[1] === 'local' || m[1] === 'dry-run' || m[1] === 'read-only') {
      // (a valued `--read-only=x` is counted, so a second `--read-only` is "given more than once", but it is never the bare flag)
      if (m[2] !== undefined && m[1] !== 'read-only') return `\`${w}\` is not the bare \`--${m[1]}\` flag`;
      seen[m[1]].push(m[2] === undefined ? true : w);
      if (m[2] === undefined && m[1] !== 'linked' && !terminated && !isValue) real[m[1]] += 1;
      continue;
    }
    let value = m[3];
    if (m[2] === undefined) { value = rest[i + 1]; i += 1; }
    if (value === undefined) return `\`--${m[1]}\` has no value`;
    seen[m[1]].push(value);
    if (!terminated && !isValue) real[m[1]] += 1;
  }
  for (const [name, list] of Object.entries(seen)) if (list.length > 1) return `\`--${name}\` is given more than once`;
  const [dbUrl] = seen['db-url'];
  const [projectRef] = seen['project-ref'];
  const [remoteFlag] = seen.remote;
  const remoteValue = typeof remoteFlag === 'string' ? remoteFlag : undefined;
  const isLocal = seen.local.length === 1 && real.local === 1;
  const linked = seen.linked.length === 1;
  const hasRemote = remoteFlag !== undefined;
  // a real bare `--read-only` on `db query` runs the statement in a read-only transaction (owner 2026-11-20: it passes for any target; the other subcommands ignore the flag)
  const readOnly = sub[0] === 'db' && sub[1] === 'query' && seen['read-only'].length === 1 && seen['read-only'][0] === true && real['read-only'] === 1;
  if (isLocal && (linked || dbUrl !== undefined || projectRef !== undefined || hasRemote)) return '`--local` is combined with a remote target flag';
  if (hasRemote && (linked || dbUrl !== undefined || projectRef !== undefined)) return '`--remote` is combined with another target flag';
  if (linked && (dbUrl !== undefined || projectRef !== undefined)) return '`--linked` is combined with another target flag';
  if (dbUrl !== undefined && projectRef !== undefined) return '`--db-url` is combined with `--project-ref`';
  // (a read-only `db query` lets a non-literal target value through too; a repeated or conflicting target flag, above, is refused with it)
  for (const v of [dbUrl, projectRef, remoteValue]) if (v !== undefined && !readOnly && NON_LITERAL.test(v.replace(SSLMODE_ONLY, '').replace('@[::1]:', '@:'))) return `the target value \`${v}\` is not a literal`;
  const hasTarget = linked || dbUrl !== undefined || projectRef !== undefined || hasRemote;
  if (local && !hasTarget) return null;
  if (isLocal) return null;
  if (dbUrl !== undefined && real['db-url'] === 1 && localDbUrl(dbUrl)) return null;
  if (remoteValue !== undefined && real.remote === 1 && (localDbUrl(remoteValue) || isDevRef(remoteValue, state))) return null;
  if (projectRef !== undefined && real['project-ref'] === 1 && isDevRef(projectRef, state)) return null;
  if (readOnly) return null;
  if (sub[0] === 'db' && sub[1] === 'push' && seen['dry-run'].length === 1 && real['dry-run'] === 1 && !hasRemote) return null;
  for (const name of ['db-url', 'project-ref']) if (seen[name].length === 1 && real[name] === 0) return `the \`--${name}\` follows \`--\` or an option that may take it as its value; put the target flag first`;
  const what = dbUrl !== undefined ? 'a `--db-url` that is not a plain localhost URI'
    : projectRef !== undefined ? `\`--project-ref ${projectRef}\`, which the owner has not declared dev`
      : hasRemote ? (remoteValue !== undefined ? `\`--remote=${remoteValue}\`, which is neither a plain localhost URI nor a dev project` : '`--remote`, the linked project')
        : linked ? '`--linked`' : 'no `--local` or other target flag (it defaults to the linked project)';
  return `\`supabase ${sub.join(' ')}\` can reach a non-local database: ${what}`;
}

// the path of the URL that starts `after` (the text after the host) names only its own project: no dot segment, encoded slash, backslash or second project ref (curl resolves `/../` before it sends)
function cleanApiPath(after) {
  const p = (/^[^\s'"?#]*/.exec(after) ?? [''])[0];
  if (/%2f|%5c|\\/i.test(p)) return false;
  const segs = p.split('/').slice(1);
  if (segs.some((g) => /^(?:\.|%2e){1,2}$/i.test(g))) return false;
  return !segs.slice(3).some((g) => /^[a-z0-9]{20}$/i.test(g));
}

// B10: a word that holds a whole command line (a quoted string given to doppler / nix-shell / ssh / docker exec / git rebase -x): the text of the word, or of the value of `--opt=value`
const commandText = (w) => (w.startsWith('--') && w.includes('=') ? w.slice(w.indexOf('=') + 1) : w);
// the pipeline's own CLI takes prose in --built / --summary / --reason / --owner-quote / --line / --body (copied verbatim, F4); sed's script text is a residual (F7)
const PIPELINE_BINS = new Set(['pipeline.mjs', 'pipeline']);
// (only when the pipeline CLI is the program that runs: word 0 is the bin, or node's first non-option word is the script; a container, session or project NAMED pipeline is not)
const isPipelineBin = (argv) => {
  const n = commandName(argv[0]);
  if (PIPELINE_BINS.has(n)) return true;
  const script = argv.slice(1).find((a) => !a.startsWith('-'));
  return n === 'node' && script !== undefined && PIPELINE_BINS.has(commandName(script));
};
// the word that IS the program of an inline interpreter (`node -e|--eval|-p|--print CODE`, `--eval=CODE`, `python|python3|pythonX.Y -c CODE`): JavaScript / Python source, not a shell line, so it is not reparsed (owner 2026-11-20; a shell's `-c` stays read). The same residual covers the program text of awk, perl, ruby, php, osascript and `vim -c` (owner 2026-11-24: not guarded). Its residual is in docs/cli.md
const isInlineProgram = (words, i) => {
  const n = commandName(words[0]);
  if (n === 'node') return ['-e', '--eval', '-p', '--print'].includes(words[i - 1]) || /^--(?:eval|print)=/.test(words[i]);
  return /^python(?:\d+(?:\.\d+)?)?$/.test(n) && words[i - 1] === '-c';
};
// (#1547: the program text of `perl` / `ruby` `-e|-E` (or a switch cluster ending in it, `-pe`, `-lne`): its words are code, so a `*` in it is no glob that could match a family name
// (`perl -0pi -e 's/\*\*X/Y/' notes.md`); a family name written in it is still refused, as the docs/cli.md residual says)
// (R1-B1: only an `-e` the interpreter still reads as a switch: after `--` or the first operand (`perl -e … -- -e 'psq?'`) every word is an argument, and a switch that takes a separate
// value is not known here, so it ends the scan too (the word stays checked); R1-F1: `-0` with its octal digits (`-0pe`, `-0777pe`) is part of the cluster; `-E` is perl's only (ruby's takes an encoding))
// (#1563: the known switches that take their value as the NEXT word -- perl `-I dir`; ruby `-I dir`, `-r lib`, `-E enc`, `-C dir` -- consume it, so `perl -I lib -pe CODE` reads CODE as
// program text, and `perl -I -e 'psq?'` reads `-e` as the directory, leaving `'psq?'` checked; R1-B1: a cluster ENDING in one of those letters (`-wI`, `-wC`) also takes the next word,
// and R1-F1: a long option (`ruby --disable X`) may take the next word too, so both end the scan (the word stays checked) instead of being skipped)
const SEPARATE_VALUE_SWITCHES = { perl: new Set(['-I']), ruby: new Set(['-I', '-r', '-E', '-C', '-X']) };
// (#1596: a word that is no program cluster is walked LETTER BY LETTER: a valueless switch lets the walk go on, the first switch that takes a value holds the rest of the word (`-rlogger`, `-wrlogger`,
// `-Iinc_I`, perl's `-CI`), or, when it is the last letter, the next word (`-wr logger`, `-wI dir`); the letters that only take an attached value (perl `-M`) end the word, ruby's `-K` takes the ONE letter after it and the walk goes on (`-KuI` is `-Ku` then `-I`), an `e` (perl also `E`) with text after it holds the rest of the word as its program, ruby's `-W:category` the rest of the word, and a letter in neither list
// ends the scan (return false: the word stays checked), so a missed flag fails closed, never open (R2-B1 / R3; R2-B2: a `--name=value` long option holds its value))
const VALUELESS_SWITCHES = { perl: new Set('wnpastTUWXcSf'), ruby: new Set('wvnpalscdySU') };
const VALUE_SWITCHES = { perl: new Set('IMmxiFCD'), ruby: new Set('rIECXxiF') }; // (the next word is the value only for the ones in SEPARATE_VALUE_SWITCHES)
const DIGIT_SWITCHES = { perl: new Set('l0'), ruby: new Set('0WT') }; // (`-l`, `-0`, ruby's `-W` / `-T` take only the digits that follow)
// the walk of one word `-xyz…`: 'word' (the whole word is read, the next one is a new word), 'next' (the next word is a switch's value), 'program' (the last letter is `e`: the next word is the program text, R2-B2) or 'end' (a letter that is unknown)
const walkCluster = (n, w) => {
  for (let k = 1; k < w.length; k += 1) {
    const c = w[k];
    if (VALUELESS_SWITCHES[n].has(c)) continue;
    if (n === 'ruby' && c === 'K') { k += 1; continue; }
    if (c === 'e' || (n === 'perl' && c === 'E')) return k + 1 < w.length ? 'word' : 'program';
    if (c === 'W' && w[k + 1] === ':') return 'word';
    if (DIGIT_SWITCHES[n].has(c)) { while (/[0-9]/.test(w[k + 1] ?? '')) k += 1; continue; }
    if (!VALUE_SWITCHES[n].has(c)) return 'end';
    if (k + 1 < w.length) return 'word';
    return SEPARATE_VALUE_SWITCHES[n].has(`-${c}`) ? 'next' : 'word';
  }
  return 'word';
};
const isScriptText = (words, i) => {
  const n = commandName(words[0] ?? '');
  if (n !== 'perl' && n !== 'ruby') return false;
  const cluster = n === 'perl' ? /^-(?:0[0-7]*(?![0-7])|[npaslw])*[eE]$/ : /^-(?:0[0-7]*(?![0-7])|[npaslw])*e$/; // (#1620: an octal run is taken whole: the same words match, but a long run of `0`s no longer splits every possible way)
  for (let j = 1; j < i; j += 1) {
    const w = words[j];
    if (cluster.test(w)) { if (j + 1 === i) return true; j += 1; continue; }
    if (SEPARATE_VALUE_SWITCHES[n].has(w)) { j += 1; continue; }
    if ((w.startsWith('--') && !w.includes('=')) || w === '-' || !w.startsWith('-')) return false;
    if (w.startsWith('--')) continue;
    const walk = walkCluster(n, w);
    if (walk === 'end') return false;
    if (walk === 'program') { if (j + 1 === i) return true; j += 1; continue; }
    if (walk === 'next') j += 1;
  }
  return false;
};
const NESTED_UNREAD = 'a quoted command string the guard could not read whole';
const MAX_REPARSE_DEPTH = 2;

// the supabase calls of one command read from a quoted string: word 0 (after the parser's own unwrapping of npx / timeout / env …) is the binary; a package manager head keeps the later-word rule (F8); a variable head is B9
function reparsedRefusal(text, state, reparse, depth) {
  // (zsh's `>>&` appends both streams to the next word; the parser reads it as `>>` then a `&` separator and would split the command, so it is read as the plain `>>` here)
  const inner = reparse(text.replace(/>>&/g, '>>'));
  if (!inner || inner.truncated || inner.undecidable) return NESTED_UNREAD;
  for (const c of inner) {
    const argv = c.argv ?? [];
    const typed = typedWords(c);
    // (the words as typed too, for the word-0 judgement only: the parser keeps the backslash of `supa\base` in argv, the typed words read it as the shell does)
    for (const words of typed !== argv && typed.join('\0') !== argv.join('\0') ? [argv, typed] : [argv]) {
      if (!words.length) continue;
      let why = null;
      if (isSbWord(words[0])) why = supabaseRefusal(words.slice(1), state);
      else if (PM_HEADS.has(commandName(words[0]))) {
        for (const call of supabaseCalls(words, false)) why ??= supabaseRefusal(call.rest, state);
      } else why = variableHeadRefusal(words, state);
      if (why) return why;
    }
    // (R4-F3: the data-command test and the inner words stay on argv, so `sudo rg -n "supabase db push" docs` is a search, as at the top level)
    if (!argv.length || isDataWords(argv) || commandName(argv[0]) === 'sed') continue;
    for (const [i, w] of argv.entries()) {
      if (isInlineProgram(argv, i)) continue;
      // (a word that is the whole text just read -- the parser lists a `$(…)` word as its own command -- reads the same again: its commands are already judged)
      if (!sbTokenHead(w) || commandText(w) === text) continue;
      if (depth >= MAX_REPARSE_DEPTH) return NESTED_UNREAD;
      const why = reparsedRefusal(commandText(w), state, reparse, depth + 1);
      if (why) return why;
    }
  }
  return null;
}

// B9: the command is run through a variable (`$SB db push`, `"$(command -v supabase)" db push`): when word 0 itself is non-literal (a literal last component, `"$HOME/.cargo/bin/cargo"`, is a program) and the first later non-flag word is a subcommand head, the words after word 0 are judged
function variableHeadRefusal(words, state) {
  if (!nonLiteralHead(words)) return null;
  const { rest } = skipGlobals(words.slice(1));
  const at = rest.findIndex((w) => !w.startsWith('-'));
  if (at < 0 || !isSubcommandHead(rest[at])) return null;
  const why = supabaseRefusal(words.slice(1), state);
  // (the group name alone prints help, and a word after the head that no subcommand is named like -- a quoted `'.shell echo hi'`, a path -- makes the line a sqlite / psql file argument, not a supabase subcommand: `Q=sqlite3; $Q db '.shell x'`, `$Q db < q.sql`)
  const next = rest[at + 1];
  if (why && /is not a subcommand the guard knows/.test(why) && (next === undefined || (!next.startsWith('-') && !/^[a-z][a-z0-9-]*$/.test(next) && !NON_LITERAL_WORD.test(next)))) return null;
  return why;
}

// ---- Task 5 (B1b): the psql family -----------------------------------------------------------------------------------------------------
// A tripwire, not a boundary: an agent-run line that runs psql or another Postgres client cannot, BY ITS OWN COMMAND LINE, point the client at a non-local database. Two psql shapes pass
// (a strict host psql to one literal localhost URI; psql inside a local Supabase container through `docker exec`); every other family line is refused ("the owner runs this").
// Fail closed, a false refusal over any bypass; every scan is one linear pass, no regex over flag shapes (#688), no quote / comment / dollar-quote tracking in the SQL text.
// What the local server or a container does once connected, container configuration and a daemon behind a local socket are named residuals (docs/cli.md "Live database guard").
const PG_NAMES = ['psql', 'pg_dump', 'pg_restore', 'pg_dumpall', 'pgcli', 'usql', 'dropdb', 'createdb', 'vacuumdb', 'reindexdb', 'clusterdb', 'pgbench', 'pg_basebackup', 'pg_receivewal', 'createuser', 'dropuser', 'pg_amcheck', 'pg_recvlogical', 'pg_isready', 'vacuumlo', 'oid2name',
  'pg_upgrade', 'pg_ctl', 'pg_resetwal', 'pg_rewind', 'pg_controldata', 'pg_waldump', 'pg_verifybackup', 'pg_archivecleanup', 'pg_checksums', 'pg_test_fsync', 'pg_test_timing', 'pg_createsubscriber', 'pg_combinebackup', 'pg_walsummary', 'pg_ctlcluster', 'pg_lsclusters', 'pg_createcluster', 'pg_dropcluster', 'pg_upgradecluster', 'pg_conftool'];
const PG_SET = new Set(PG_NAMES);
// third-party clients without a `pg_` prefix: judged as a COMMAND word only (word 0, a launcher's operand), never in PG_TOKEN or PG_SET, so `git switch pgloader` and `rg pgbadger docs` stay plain operands
const PG_CMD_ONLY = new Set(['pgloader', 'pgcenter', 'pgbadger', 'pgcopydb', 'pgbackrest']);
// a family WORD (word 0 or a later word): psql, the always-refused tools and any other `pg_*` program but pg_config (some work offline; refusing them costs little)
const pgWord = (w) => { const n = commandName(w); return PG_SET.has(n) || PG_CMD_ONLY.has(n) || (n.startsWith('pg_') && n !== 'pg_config'); };
// a family TOKEN in a line's text: the name as the LAST path component of a word (same shape as SB_TOKEN_SRC); `pg_class`, `psql_x`, `psql.md`, `@scope/psql-x` are not tokens
const PG_TOKEN = new RegExp(String.raw`(?<![\w.@-])(?:${PG_NAMES.join('|')})(?:\.(?:exe|cmd|bat))?(?![\w/.\-_])`, 'i');
const SDB_TEXT = /supabase_db_/i;
const PG_ENV_NAME = /\b(?:PG[A-Z_]+|DATABASE_URL|DOCKER_[A-Z_]+)\b/;
const DOCKER_HINT = 'the shape that passes is `docker exec -i supabase_db_<name> psql -X -U postgres -d postgres -f - < file.sql`';

// ---- the SQL text scan (host -c, docker -c, the docker file): every rule over-reads, nothing is skipped ----
const DESCRIBE_BASE = ['d', 'da', 'dA', 'dAc', 'dAf', 'dAo', 'dAp', 'db', 'dc', 'dC', 'dconfig', 'dd', 'dD', 'ddp', 'dE', 'des', 'det', 'deu', 'dew', 'df', 'dF', 'dFd', 'dFp', 'dFt', 'dg', 'di', 'dl', 'dL', 'dm', 'dn', 'do', 'dO', 'dp', 'dP', 'drds', 'drg', 'dRp', 'dRs', 'ds', 'dt', 'dT', 'du', 'dv', 'dx', 'dX', 'dy'];
// exact meta-command names (`\` + the run up to a space, a tab or the next backslash): the separator ('') and `\.`, display and variable commands, the conditional family, the describe family
const META_OK = new Set(['', '.', 'set', 'unset', 'echo', 'qecho', 'warn', 'pset', 'timing', 'x', 'a', 't', 'f', 'H', 'C', 'q', 'quit', 'if', 'elif', 'else', 'endif', 'conninfo', 'errverbose', 'gdesc', 'l', 'l+', 'list', 'list+', 'g', 'gx',
  ...DESCRIBE_BASE.flatMap((n) => [n, `${n}+`, `${n}S`, `${n}S+`, `${n}+S`])]);
const SET_LINE = /^[ \t]*\\set[ \t]+[a-z][a-z0-9_]*(?:[ \t]+(?:[A-Za-z0-9_.-]+|'[A-Za-z0-9_ .,@/-]*'))?[ \t]*$/;
// (the one upper-case name allowed, as `-v ON_ERROR_STOP` is: exactly this line and nothing else)
const SET_ON_ERROR_STOP = /^[ \t]*\\set[ \t]+ON_ERROR_STOP[ \t]+(?:on|off|1|0|true|false)[ \t]*$/;
const SQL_WORDS = ['program', 'dblink', 'fdw', 'plpython', 'plperlu', 'pltclu', 'plsh'];
const isMetaSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v';
const isAlpha = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
const isNameChar = (ch) => isAlpha(ch) || (ch >= '0' && ch <= '9') || ch === '_';
// `:'name'` / `:"name"` at t[j] (the quote), name `^[a-z][a-z0-9_]*$`
function quotedVariable(t, j) {
  const q = t[j];
  let k = j + 1;
  if (!(t[k] >= 'a' && t[k] <= 'z')) return false;
  while (k < t.length && ((t[k] >= 'a' && t[k] <= 'z') || (t[k] >= '0' && t[k] <= '9') || t[k] === '_')) k += 1;
  return t[k] === q;
}
/** @returns {string|null} why the text may not be run through a local-only psql, or null */
export function psqlTextRefusal(text, { host = false } = {}) {
  const t = String(text).replace(/\r\n/g, '\n');
  if (t.includes('\r')) return 'a carriage return that is not part of a CRLF line end';
  if (t.includes('\0')) return 'a NUL byte';
  const lines = t.split('\n');
  for (let n = 0; n < lines.length; n += 1) {
    const line = lines[n];
    let bs = line.indexOf('\\');
    if (bs < 0) continue;
    if (host) return `a backslash on line ${n + 1} (a meta-command or an escape)`;
    if (line.includes('`')) return `a backtick on line ${n + 1}, which also holds a backslash`;
    while (bs >= 0) {
      let j = bs + 1;
      while (j < line.length && line[j] !== '\\' && !isMetaSpace(line[j])) j += 1;
      const name = line.slice(bs + 1, j);
      if (!META_OK.has(name)) return `the meta-command \`\\${name}\` on line ${n + 1} is not on the allow-list`;
      if ((name === 'g' || name === 'gx') && line.slice(j).trim() !== '') return `\`\\${name}\` with text after it on line ${n + 1}`;
      if (name === 'pset') { let k = j; while (k < line.length && line[k].trim() === '') k += 1; if (line[k] === 'p' || line[k] === 'P') return `\`\\pset\` of a pager setting on line ${n + 1}`; }
      if (name === 'set' && !SET_LINE.test(line) && !SET_ON_ERROR_STOP.test(line)) return `a \`\\set\` on line ${n + 1} that is not \`\\set <name> [<plain value>]\``;
      bs = line.indexOf('\\', j);
    }
  }
  // interpolation: only the quoted forms (the `:<digit>` pass below rests on the guard's own name rule and allow-list, not on a psql rule); a run of three or more colons, or any other colon followed by a name, a quote, `{` or a non-ASCII byte, is refused (unquoted `:name` inserts raw text and psql's own variables carry server text)
  for (let i = 0; i < t.length;) {
    if (t[i] !== ':') { i += 1; continue; }
    let j = i;
    while (t[j] === ':') j += 1;
    const run = j - i;
    if (run >= 3) return 'a run of three or more colons';
    const ch = t[j];
    // (a single colon and a digit passes: psql itself would read `:1` as a variable, but the guard lets none be set, since `\set` and `-v` take only `[a-z]…` names and `\gset`, `\getenv` and `\prompt` are off the allow-list; `08:30`, `"a":5`, `a[1:3]` pass. Loosen either and this pass must go)
    if (ch !== undefined && ((isNameChar(ch) && !(run === 1 && ch >= '0' && ch <= '9')) || ch === "'" || ch === '"' || ch === '{' || ch.charCodeAt(0) >= 0x80)) {
      const ok = (run === 1 && (ch === "'" || ch === '"') && quotedVariable(t, j)) || (run === 2 && isAlpha(ch));
      if (!ok) return `a \`:${ch}\` interpolation or colon form the guard does not read`;
    }
    i = j;
  }
  const lower = t.toLowerCase();
  for (const w of SQL_WORDS) if (lower.includes(w)) return `the SQL word \`${w}\``;
  if (/alter\s+system/.test(lower)) return 'the SQL words `alter system`';
  return null;
}

// ---- psql's own command line: exact option names, every word a proven literal ----
const PSQL_BOOL_SHORT = 'XAtqxaebEnw1Hz0';
const PSQL_VALUE_SHORT = new Map([['c', 'command'], ['f', 'file'], ['d', 'dbname'], ['U', 'username'], ['v', 'set'], ['F', 'fsep'], ['R', 'rsep'], ['T', 'tattr'], ['P', 'pset']]);
const PSQL_BOOL_LONG = new Set(['no-psqlrc', 'tuples-only', 'no-align', 'quiet', 'csv', 'html', 'expanded', 'echo-all', 'echo-errors', 'echo-queries', 'single-transaction', 'no-password', 'field-separator-zero', 'record-separator-zero']);
const PSQL_VALUE_LONG = new Map([['command', 'command'], ['file', 'file'], ['dbname', 'dbname'], ['username', 'username'], ['set', 'set'], ['variable', 'set'], ['field-separator', 'fsep'], ['record-separator', 'rsep'], ['table-attr', 'tattr'], ['pset', 'pset']]);
const IDENT = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const SET_NAME = /^[a-z][a-z0-9_]*$/;
const SET_VALUE = /^[A-Za-z0-9_.-]*$/;
const UNQUOTED_CHANGES = /[*?[\]{}$~\\`\s]/;

// -> { why } | { norc, command: [], file: [], dbname: [], username: [], set: [], pos: [] }; `lit`: the command's litWords
function parsePsqlArgs(args, lit) {
  const r = { norc: false, command: [], file: [], dbname: [], username: [], set: [], fsep: [], rsep: [], tattr: [], pset: [], pos: [] };
  const bad = (why) => ({ why });
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i];
    if (!lit.has(w)) return bad(`\`${w}\` is not a plain literal word`);
    const take = (inline) => {
      if (inline !== undefined) return inline;
      i += 1;
      return i < args.length && lit.has(args[i]) ? args[i] : null;
    };
    if (w === '--' || w === '-') return bad(`\`${w}\``);
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq < 0 ? w.slice(2) : w.slice(2, eq);
      if (PSQL_BOOL_LONG.has(name)) {
        if (eq >= 0) return bad(`\`${w}\``);
        if (name === 'no-psqlrc') r.norc = true;
        continue;
      }
      const kind = PSQL_VALUE_LONG.get(name);
      if (!kind) return bad(`the option \`--${name}\` is not one the guard reads`);
      const value = take(eq >= 0 ? w.slice(eq + 1) : undefined);
      if (value === null) return bad(`\`--${name}\` has no literal value`);
      r[kind].push(value);
      continue;
    }
    if (w.startsWith('-')) {
      for (let k = 1; k < w.length; k += 1) {
        const ch = w[k];
        if (PSQL_BOOL_SHORT.includes(ch)) { if (ch === 'X') r.norc = true; continue; }
        const kind = PSQL_VALUE_SHORT.get(ch);
        if (!kind) return bad(`the option \`-${ch}\` is not one the guard reads`);
        const rest = w.slice(k + 1);
        const value = take(rest === '' ? undefined : rest);
        if (value === null) return bad(`\`-${ch}\` has no literal value`);
        r[kind].push(value);
        break;
      }
      continue;
    }
    r.pos.push(w);
  }
  return r;
}

// the text appears in the raw command between plain single quotes (`$'…'` is decoded by the parser's own reader, which may differ from the shell's)
function singleQuotedIn(raw, t) {
  const q = `'${t}'`;
  for (let at = raw.indexOf(q); at >= 0; at = raw.indexOf(q, at + 1)) if (raw[at - 1] !== '$') return true;
  return false;
}

// the checks both shapes share on a parsed command line; `host` picks the text rules
function psqlArgsRefusal(r, c, host, scanRaw) {
  for (const v of r.set) {
    const eq = v.indexOf('=');
    if (eq < 0 || !(SET_NAME.test(v.slice(0, eq)) || v.slice(0, eq) === 'ON_ERROR_STOP') || !SET_VALUE.test(v.slice(eq + 1))) return `the variable \`-v ${v}\` is not \`name=plain value\``;
  }
  if (r.pset.some((v) => v.toLowerCase().startsWith('p'))) return 'a `-P` pager setting';
  for (const t of r.command) {
    // written single-quoted in the raw command: no `$`, backtick or quote can change it between what the guard read and what runs
    if (/['$`]/.test(t) || !singleQuotedIn(String(c.raw), t)) return `a \`-c\` text that is not written single-quoted without \`$\`, a backtick or a quote (\`${t.slice(0, 40)}\`)`;
    const why = psqlTextRefusal(t, { host });
    if (why) return `the \`-c\` text holds ${why}`;
  }
  // an `&` outside the `-c` texts just proven single-quoted is a background job or `&&` (an `&` inside one is SQL: bit and, array overlap)
  let rest = String(scanRaw ?? '');
  for (const t of r.command) rest = withoutSingleQuoted(rest, t);
  if (hasBareAmp(rest)) return 'the psql command is run in the background or joined with `&&`';
  return null;
}

// the raw text without the plain single-quoted copies of `t` (a `$'…'` one is not removed: the parser decodes it by its own reader)
function withoutSingleQuoted(raw, t) {
  const q = `'${t}'`;
  let out = '';
  let from = 0;
  for (let at = raw.indexOf(q); at >= 0; at = raw.indexOf(q, from)) {
    if (raw[at - 1] === '$') { out += raw.slice(from, at + 1); from = at + 1; continue; }
    out += raw.slice(from, at);
    from = at + q.length;
  }
  return out + raw.slice(from);
}

// the strict host URI: `postgresql://user[:pw]@127.0.0.1|localhost|[::1]:port/db`, no query, no percent-encoding, one host
function strictLocalUri(v) {
  if (!v.startsWith('postgresql://')) return false;
  for (const ch of v) if (!(isNameChar(ch) || ch === '.' || ch === ':' || ch === '@' || ch === '/' || ch === '[' || ch === ']' || ch === '-')) return false;
  if (!localDbUrl(v)) return false;
  const u = new URL(v);
  return u.port !== '' && u.pathname.length > 1;
}

// `&` that is not part of `2>&1` / `&>`: a background job or `&&` (the parser drops a trailing `&`)
const hasBareAmp = (text) => { for (let i = 0; i < text.length; i += 1) if (text[i] === '&' && text[i - 1] !== '>' && text[i + 1] !== '>') return true; return false; };

// rule 0: the command is the only one on the line, at depth 0, with nothing around it
function aloneRefusal(c, x) {
  if (x.depth > 0) return 'psql inside script text the guard reads again (a here-doc or piped shell, a script, eval, a held command line) cannot be judged';
  if (x.cmds.length !== 1) return 'the psql command is not the only command on the line (a separator, pipe, substitution or redirect-only command is around it)';
  if (c.pipe === true || stdinFed(c)) return 'the psql command is in a pipe';
  if (Object.keys(c.env ?? {}).length) return 'the psql command carries an environment assignment';
  return null;
}

// the same string twice in a guarded argv, one copy quoted and one not, shares one literal verdict: refused when the string needs quoting to be literal
function repeatRefusal(argv) {
  const seen = new Set();
  for (const w of argv) {
    if (seen.has(w) && UNQUOTED_CHANGES.test(w)) return `the word \`${w.slice(0, 40)}\` appears twice`;
    seen.add(w);
  }
  return null;
}
const hasInputRedirect = (c) => (c.redirects ?? []).some((r) => String(r.op).startsWith('<') || r.fd === 0);

// -> reason | null. `p`: { aligned, cut, typed }
function hostPsqlRefusal(c, x, p) {
  const argv = c.argv;
  const lit = c.litWords ?? new Set();
  if (!lit.has(argv[0]) || !(argv[0] === 'psql' || argv[0].startsWith('/'))) return 'the psql program is not a plain literal `psql` or an absolute path';
  const prefixOk = p.aligned && (p.cut === 0 || (p.cut === 2 && p.typed[0] === 'timeout' && /^[0-9]+[smhd]?$/.test(p.typed[1])));
  if (!prefixOk) return 'psql is run through a wrapper or launcher (only a bare `timeout <seconds>` in front is read)';
  const args = argv.slice(1);
  if (args.length === 1 && ['--version', '-V', '--help', '-?'].includes(args[0]) && lit.has(args[0])) return null;
  const alone = aloneRefusal(c, x);
  if (alone) return alone;
  const dup = repeatRefusal(argv);
  if (dup) return dup;
  const r = parsePsqlArgs(args, lit);
  if (r.why) return `psql ${r.why}`;
  if (!r.norc) return 'psql is run without `-X` (a psqlrc can run `\\c` or shell escapes)';
  if (r.command.length === 0) return 'psql has no `-c` text for the guard to read';
  if (r.file.length || r.username.length) return 'psql reads a file or names a user outside the URI';
  const sources = [...r.dbname, ...r.pos];
  if (sources.length !== 1 || !strictLocalUri(sources[0])) return 'psql names no single plain localhost URI (`postgresql://user:pw@127.0.0.1:<port>/<db>`, no `?`, no `-h` / `-p` / `-U`, no `host=` word)';
  if (hasInputRedirect(c)) return 'psql reads input from a redirect or here-doc';
  const env = x.io.env ?? {};
  for (const n of ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGSYSCONFDIR', 'PGOPTIONS']) if (Object.hasOwn(env, n)) return `the hook's environment sets ${n}, which can move the host`;
  return psqlArgsRefusal(r, c, true, x.scanRaw);
}

// ---- docker psql: the Docker endpoint is proven local from the files Docker itself reads ----
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Docker reads these files with Go's encoding/json, which matches a field name case-insensitively (`CurrentContext`, `host`, the Kelvin sign for k, the long s for s): any other spelling of the key is refused, not read as absent
const foldKey = (k) => k.toUpperCase().toLowerCase();
const oddKey = (obj, name) => Object.keys(obj).find((k) => k !== name && foldKey(k) === foldKey(name));
function dockerEndpointRefusal(io) {
  const env = io.env ?? {};
  for (const n of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG']) if (Object.hasOwn(env, n)) return `the hook's environment sets ${n}, which can point docker at another daemon`;
  if (typeof io.readBytes !== 'function' || typeof io.home !== 'string' || io.home === '') return 'the guard cannot read the Docker config';
  const readJson = (file) => {
    const r = io.readBytes(file);
    if (r?.absent) return { absent: true };
    if (!r?.ok) return { why: `the guard could not read ${file}` };
    try { return { json: JSON.parse(strictUtf8.decode(r.ok)) }; } catch { return { why: `${file} is not valid UTF-8 JSON` }; }
  };
  const cfg = readJson(path.join(io.home, '.docker', 'config.json'));
  if (cfg.why) return cfg.why;
  if (cfg.absent) return null; // no config: the default context
  if (cfg.json === null || typeof cfg.json !== 'object' || Array.isArray(cfg.json)) return 'the Docker config is not a JSON object';
  if (oddKey(cfg.json, 'currentContext')) return 'the Docker config spells currentContext with other letter case, which Docker still reads';
  const cur = cfg.json.currentContext;
  if (cur === undefined || cur === '' || cur === 'default') return null;
  if (typeof cur !== 'string') return 'the Docker config\'s currentContext is not a string';
  const meta = readJson(path.join(io.home, '.docker', 'contexts', 'meta', createHash('sha256').update(cur).digest('hex'), 'meta.json'));
  if (meta.why) return meta.why;
  if (meta.absent) return `the Docker context \`${cur}\` has no meta file the guard can read`;
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const endpoints = isObj(meta.json) ? meta.json.Endpoints : undefined;
  const dockerEp = isObj(endpoints) ? endpoints.docker : undefined;
  if ((isObj(meta.json) && oddKey(meta.json, 'Endpoints')) || (isObj(dockerEp) && oddKey(dockerEp, 'Host'))) return `the Docker context \`${cur}\` spells a key with other letter case, which Docker still reads`;
  const hostName = isObj(dockerEp) ? dockerEp.Host : undefined;
  const local = io.platform === 'win32' ? 'npipe:////./pipe/' : 'unix:///';
  if (typeof hostName !== 'string' || !hostName.startsWith(local)) return `the Docker context \`${cur}\` does not use a local socket`;
  return null;
}

function dockerPsqlRefusal(c, x, p) {
  const argv = c.argv;
  const lit = c.litWords ?? new Set();
  const alone = aloneRefusal(c, x);
  if (alone) return alone;
  if (argv[0] !== 'docker' || !p.aligned || p.cut !== 0) return 'docker is run through a wrapper or is not the plain `docker` command';
  if (!argv.every((w) => lit.has(w))) return 'a word of the docker line is not a plain literal';
  const dup = repeatRefusal(argv);
  if (dup) return dup;
  let i = 1;
  if (argv[i] === 'container') i += 1;
  if (argv[i] !== 'exec') return 'the docker subcommand is not `exec`';
  i += 1;
  let interactive = false;
  while (argv[i]?.startsWith('-')) {
    if (argv[i] !== '-i' && argv[i] !== '--interactive') return `the docker exec option \`${argv[i]}\` is not allowed (only \`-i\`)`;
    interactive = true;
    i += 1;
  }
  const container = argv[i];
  if (typeof container !== 'string' || !/^supabase_db_[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) return 'the container is not a literal `supabase_db_<name>`';
  if (argv[i + 1] !== 'psql') return 'the program run in the container is not `psql`';
  const r = parsePsqlArgs(argv.slice(i + 2), lit);
  if (r.why) return `psql ${r.why}`;
  if (!r.norc) return 'psql is run without `-X` (a psqlrc inside the container can run `\\c`)';
  for (const v of [...r.dbname, ...r.username, ...r.pos]) if (!IDENT.test(v)) return `\`${v}\` is not a plain identifier`;
  if (r.dbname.length > 1 || r.username.length > 1 || r.pos.length > 2) return 'psql names a database or user more than once';
  if (r.file.length > 1 || (r.file.length === 1 && r.file[0] !== '-')) return 'psql reads a file other than stdin (`-f -`); a path would be inside the container';
  const bad = psqlArgsRefusal(r, c, false, x.scanRaw);
  if (bad) return bad;
  const endpoint = dockerEndpointRefusal(x.io);
  if (endpoint) return endpoint;
  const stdin = r.file.length === 1 || r.command.length === 0;
  const redirects = c.redirects ?? [];
  if (!stdin) {
    if (hasInputRedirect(c)) return 'psql is given input that it never reads (`-c` only); remove the redirect';
    return null;
  }
  if (!interactive) return 'psql reads stdin, so `docker exec` needs `-i` (without it nothing is forwarded)';
  // (#810: a descriptor duplicate onto stdout / stderr (`2>&1`, `>&2`) cannot change what psql reads; every other redirect, one that writes a file included, stays refused; the parser marks `dup` only on an unquoted literal number, so `>& '&1'` or `>& $'\x261'`, which name a file `&1`, are no duplicate)
  const isDup = (r) => r.dup === true && r.op === '>&' && (r.fd === null || r.fd === undefined || r.fd === 1 || r.fd === 2) && /^&[12]$/.test(r.target ?? '');
  const inputs = redirects.filter((r) => !isDup(r));
  const only = inputs[0];
  if (inputs.length !== 1 || only.op !== '<' || (only.fd !== null && only.fd !== undefined && only.fd !== 0) || typeof only.target !== 'string') return 'the line must hold exactly one redirect, a plain `<` from a literal file';
  if (only.target === '' || !/^[A-Za-z0-9_./@+=,-]+$/.test(only.target)) return `the input file \`${only.target}\` is not a plain literal path`;
  // a `..` is collapsed by path.resolve before the filesystem sees a symlink in front of it, while the shell lets the kernel follow the symlink first: the guard would read another file than psql
  if (only.target.split('/').includes('..')) return `the input file \`${only.target}\` has a \`..\` component`;
  const file = path.resolve(x.io.cwd ?? process.cwd(), only.target);
  const got = typeof x.io.readBytes === 'function' ? x.io.readBytes(file) : null;
  if (!got?.ok) return `the guard could not read \`${only.target}\``;
  const bytes = got.ok;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return `\`${only.target}\` starts with a byte-order mark`;
  let text;
  try { text = strictUtf8.decode(bytes); } catch { return `\`${only.target}\` is not valid UTF-8`; }
  const why = psqlTextRefusal(text, { host: false });
  return why ? `\`${only.target}\` holds ${why}` : null;
}

// data-only commands (a small positive list): a family word after them is an operand, never a program. A bare word 0, nothing that runs a program, writes a file, reads stdin as the command line or sets env; git only with no global option
// (read-only helpers: `cd docs && rg …`, `rg … | sort | uniq`; runsProgram, which pgDataOnly applies, already refuses `sort -o` and its program options; `uniq IN OUT` writes OUT, so it is checked here)
const PG_DATA = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'which', 'type', 'echo', 'printf', 'cat', 'head', 'tail', 'wc', 'ls', 'cd', 'pwd', 'cut', 'tr', 'sort', 'uniq']);
const PG_DATA_GIT = new Set(['commit', 'grep', 'log', 'show', 'diff', 'status', 'blame', 'ls-files']);
// (#1547: gh's read-only lookups print what GitHub holds; their words (a `--search` string, a search query) are text sent to GitHub, never a program here)
const PG_DATA_GH = { issue: ['list', 'view', 'status'], pr: ['list', 'view', 'status'], search: ['issues', 'prs', 'code', 'commits', 'repos'] };
const ghLookup = (argv) => argv[0] === 'gh' && Object.hasOwn(PG_DATA_GH, argv[1]) && PG_DATA_GH[argv[1]].includes(argv[2]); // (R1-B4: own keys only, `gh toString …`)
// uniq [INPUT [OUTPUT]]: a second operand is a file it writes (line-writes.mjs reads it the same way); -f / -s / -w and their long spellings (a unique prefix too) take a value; after `--` or the first operand every word is an operand
const UNIQ_LONG_VAL = ['skip-fields', 'skip-chars', 'check-chars'];
const uniqWrites = (args) => {
  let n = 0;
  let ended = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (ended || n > 0 || a === '-' || !a.startsWith('-')) n += 1; // after the first operand every word is one (BSD / macOS uniq stops option parsing there: `uniq - -report` writes `-report`)
    else if (a === '--') ended = true;
    else if (a === '-f' || a === '-s' || a === '-w' || (a.startsWith('--') && !a.includes('=') && UNIQ_LONG_VAL.filter((o) => o.startsWith(a.slice(2))).length === 1)) i += 1;
  }
  return n > 1;
};
// a glob in a program position that can match a family name (`psq?`, `p[s]ql`, `pg?repack`, `/opt/pg/bin/*`); a linear matcher, a bracket region counts as '*' (as globMatchesHead does)
const PG_GLOB_NAMES = [...PG_NAMES, ...PG_CMD_ONLY];
const wild = (p, s) => { let i = 0; let j = 0; let star = -1; let mark = 0; while (j < s.length) { if (i < p.length && (p[i] === '?' || p[i] === s[j])) { i += 1; j += 1; } else if (i < p.length && p[i] === '*') { star = i; mark = j; i += 1; } else if (star >= 0) { i = star + 1; mark += 1; j = mark; } else return false; } while (p[i] === '*') i += 1; return i === p.length; };
// min: how many literal characters the word needs (a later word needs two, so `src/*`, `test/pg*` stay data; word 0 needs none)
const globPg = (w, min) => {
  const tok = String(w).trim().split(/\s+/)[0] ?? '';
  const b = tok.slice(tok.lastIndexOf('/') + 1);
  if (!/[*?[]/.test(b)) return false;
  if (!tok.includes('/') && !/[^*?[\]]/.test(tok)) return false; // a bare wildcard word (`*` left by arithmetic like `(1+2) * 3`) names no program
  let p = b.replace(/\\/g, '').toLowerCase();
  const o = p.indexOf('['); const cl = p.lastIndexOf(']');
  if (o >= 0 && cl > o) p = p.slice(0, o) + '*' + p.slice(cl + 1);
  if (p.replace(/[*?]/g, '').length < min) return false;
  if (PG_GLOB_NAMES.some((n) => wild(p, n))) return true;
  if (p.includes('.')) return false;
  if (p[0] === '*' && !tok.includes('/')) return false; // (a leading `*` with no directory, `*2` left by arithmetic, `*(b)`: no `pg_` prefix is proven)
  for (let i = 0; i < 3; i += 1) { if (p[i] === '*') return true; if (p[i] === undefined) return false; if (p[i] !== '?' && p[i] !== 'pg_'[i]) return false; }
  return true;
};
// a later word whose first token is a bare pg_* program name (`/usr/bin/pg_repack`, `pg_repack -h prod` inside `ssh host '…'`): never a name inside a word (`pg_class` in a SQL string) or a file with an extension
// (the intact word is judged too: a quoted path with a space, `'/opt/Postgres Tools/pg_repack'`, has its program name after the last slash; the part after a `#` is the name of a runner's package, `nix run nixpkgs#pgloader`;
// a `ProxyCommand pg_repack -h x` option string (ssh -o) runs its SECOND token)
const laterPgOne = (t0) => { const t = t0.slice(t0.lastIndexOf('#') + 1); const n = commandName(t); return (/^pg_[a-z0-9_]+$/i.test(n) || PG_CMD_ONLY.has(n)) && pgWord(t); };
const laterPgWord = (w) => {
  const s = String(w).trim();
  const toks = s.split(/\s+/);
  return [toks[0] ?? '', s].some(laterPgOne) || (toks.length > 1 && /^\w*(?:Command|Program)$/i.test(toks[0]) && laterPgOne(toks[1]));
};
// system schema and catalog names (pg_catalog, pg_toast*, pg_temp*, pg_stat_*, pg_class …) are no programs: an option or env VALUE with one passes (owner 2026-11-24, `--schema=pg_catalog`, `SCHEMA=pg_catalog node x.js`)
const PG_CATALOG = /^pg_(?:catalog|toast\w*|temp\w*|stat_\w+|statio_\w+|class|namespace|attribute|type|proc|index|indexes|roles|user|database|tables|views|settings|extension|constraint|trigger|policies|authid|depend|description|sequence|sequences|statistic|locks|matviews|shadow|am|amop|operator|opclass|collation|language|inherits|enum|range|available_\w+|prepared_\w+|replication_\w+|publication\w*|subscription\w*|foreign_\w+|cursors|timezone_\w+|file_settings|hba_file_rules)$/i;
const laterPgValue = (v) => { const s = String(v).replace(/^!/, '').trim(); return !PG_CATALOG.test(s) && laterPgWord(s); };
// the value after any NAME= or --option= of a command that is not data-only (`--rsh=pg_repack`, `-oProxyCommand=pgloader`, `SHELL=pgloader`); a catalog name is no program
// (glob = false: the word is program text (see isScriptText), which no shell expands: only a visible name counts there)
const laterPgOpt = (w, glob = true) => laterPgWord(w) || (glob && globPg(w, 2)) || (/^[^=\s]+=/.test(String(w)) && laterPgValue(String(w).slice(String(w).indexOf('=') + 1)));
const envPg = (c) => Object.values(c.env ?? {}).some(laterPgValue); // PAGER=pg_repack, GIT_SSH_COMMAND='pgloader x'
// heads whose operands are data (git add / switch, mkdir, rm, gh …), but not find / make, which can run a word
// (`gh codespace ssh -- pg_repack`, `gh extension exec …` run the words after them: no exemption there)
const ghRuns = (argv) => commandName(argv[0]) === 'gh' && argv.some((w, i) => (w === 'ssh' && ['codespace', 'cs'].includes(argv[i - 1])) || (w === 'exec' && ['extension', 'ext'].includes(argv[i - 1])));
const dataOperands = (argv) => isDataWords(argv) && !['find', 'make'].includes(commandName(argv[0])) && !ghRuns(argv);
const pgDataOnly = (c, plain) => {
  if (!plain || runsProgram(c) || writesFile(c) || stdinFed(c) || Object.keys(c.env ?? {}).length) return false;
  const w = c.argv[0];
  if (w === 'uniq' && uniqWrites(c.argv.slice(1))) return false;
  if (w === 'command' && /^-[pP]*[vV]$/.test(c.argv[1] ?? '')) return true; // a lookup (`command -v psql`), the same shape files-policy reads
  return PG_DATA.has(w) || (w === 'git' && PG_DATA_GIT.has(c.argv[1])) || ghLookup(c.argv);
};
// sed runs a program with its `e` command (`1e psql -h x`, `e psql`, `\%x%e psql`) and the `e` flag of `s` (`s|a|psql -h x|e`): every word that can be the script is read (see sedScripts), never the option words (`-e` itself); over-reads: a stray ` e ` in a pattern, a file named `e`
const SED_E_CMD = /(?:^|[^A-Za-z_])e(?:[\s;}]|$)/;
const SED_S_FLAG_E = /(?:^|[^A-Za-z_])s([^\s\\\w])(?:\\[\s\S]|(?!\1)[^\\])*\1(?:\\[\s\S]|(?!\1)[^\\])*\1[gpiImM\d]*e/;
const sedScripts = (argv) => {
  // fail closed: every word that is not an option (the operands, an option's separate value: `-l 5`, `--ex 'e x'`, whatever the abbreviation getopt accepts), the value of any `--opt=value` and the attached value of a short `-e…` (`-ee psql`, `-ne` takes the next word)
  const scripts = [];
  let operands = false;
  for (const w of argv.slice(1)) {
    if (operands || !w.startsWith('-')) scripts.push(w);
    else if (w === '--') operands = true;
    else if (w.startsWith('--')) { if (w.includes('=')) scripts.push(w.slice(w.indexOf('=') + 1)); }
    else {
      for (let k = 1; k < w.length; k += 1) {
        if (w[k] === 'e') { if (w.length > k + 1) scripts.push(w.slice(k + 1)); break; }
        if (w[k] === 'f' || w[k] === 'i' || w[k] === 'l') break;
      }
    }
  }
  return scripts;
};
const sedRuns = (argv) => sedScripts(argv).some((t) => t.length > 2000 || SED_E_CMD.test(t) || SED_S_FLAG_E.test(t)); // (a script too long to scan cheaply is taken to run)
const F4_VERBS = new Set(['exec', 'cp', 'run', 'create', 'rename', 'commit']);

// ---- the visible-program rule (owner 2026-11-24; rounds 7-12 tracked how a name could be ASSEMBLED and each fix reopened another hole) ----
// One rule instead: the guard must be able to READ the name of every program the line runs; when it cannot, the line is refused. The visible-name checks below then judge the names it can read.
// Unreadable: (1) a command head whose last path segment is not a literal word (an expansion, a substitution, a replace token); a plain `$NAME` is read as the program the environment holds, but only when no command
// of the line can write NAME (an assignment, read, printf -v, declare / export / local, a loop variable, ${NAME:=x}, arithmetic, eval / source / trap: the last ones write any name); (2) a program a launcher (xargs, parallel)
// starts from text it reads, with no literal program left after the wrappers (`xargs env`), a replace token inside the program word, or a shell without a literal `-c` script; (3) text a runner runs: eval, a shell's `-c` script
// that is not literal, a shell or at / batch / crontab that reads a pipe or a here-string with an expansion; (4) an alias with a non-literal word. A false refusal costs "the owner runs it"; a missed name costs a client on a live database.
// Residuals (docs/cli.md): the script text of node -e, python -c, awk, perl, ruby, php, osascript, vim -c; a program that runs its own operand (ssh host CMD, docker exec C CMD) given that operand by a launcher from text.
const UNREADABLE = 'the line runs a program whose name is not written on the line, so it cannot be checked for a live-database client';
// at / batch / crontab run the text they are given later, like a shell (`at -l`, `crontab -l` only read)
const deferred = (c) => { const n = commandName(c.argv[0]); return (n === 'at' || n === 'batch') ? !c.argv.slice(1).some((a) => /^-[lrdc]$/.test(a)) : n === 'crontab' && !c.argv.slice(1).some((a) => /^-[A-Za-z]*[lre]/.test(a)); };
// the last path segment of a word outside every expansion: `"$BIN"/tool` -> `tool`, `$(cd a/b; pwd)` has none (the whole word); an unbalanced expansion is the whole word
function programTail(w) {
  let depth = 0;
  let cut = -1;
  for (let i = 0; i < w.length; i += 1) {
    const ch = w[i];
    if (ch === '`') { const e = w.indexOf('`', i + 1); if (e < 0) return w; i = e; continue; }
    if (ch === '$' && (w[i + 1] === '(' || w[i + 1] === '{')) { depth += 1; i += 1; continue; }
    if (depth > 0) { if (ch === '(' || ch === '{') depth += 1; else if (ch === ')' || ch === '}') depth -= 1; continue; }
    if (ch === '/') cut = i;
  }
  return depth > 0 ? w : w.slice(cut + 1);
}
// `$NAME`, `${NAME}` or `${NAME:-plain default}` (the default is read like any literal word by the name checks)
const PLAIN_VAR = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?::?-([A-Za-z0-9_./ -]*))?\})$/;
// the names the line can write (see above): `all` any name, `blocked` a name written in a way that is not one plain assignment, `once` a name a single plain `NAME=literal` assignment sets (the program is that visible word), `scoped` a name some command's own prefix sets
const WRITES_ALL = new Set(['eval', 'source', '.', 'trap']);
const WRITES_NAMES = new Set(['read', 'declare', 'typeset', 'local', 'export', 'readonly', 'mapfile', 'readarray', 'for', 'select', 'getopts', 'let', 'integer', 'float', 'vared', 'coproc', 'zparseopts', 'wait', 'unset']);
// a command that runs in the line's own order at the top level: not in a group (brace or subshell), loop, branch, function or trap, not in the background (`kwLead`: the keyword its segment starts with, `{` included; `bg`: a trailing `&`)
const topLevel = (c) => (c.depth ?? 0) === 0 && !(c.grp?.length > 0) && !Object.values(c.ctl ?? {}).some(Boolean) && c.maybeBg !== true && c.bg !== true && c.kwLead === undefined;
function writtenNames(cmds, text) {
  const blocked = new Set();
  const once = new Map();
  const scoped = new Set(); // (names a command's own `NAME=v cmd` prefix sets: a `source $NAME` of that command is expanded before the prefix applies)
  let all = false;
  let scanAll = false; // (the text scans below: a name they cannot read is any name)
  const allCmds = []; // (the eval / source / trap commands that write any name)
  const onceCmd = new Map(); // (R17-B2: the command that sets a `once` name, and the commands that plainly run in line order at the top level: not in a group, loop, branch, function or pipeline, not conditional or in the background)
  const plain = new Set();
  const pos = new Map();
  const names = (v) => String(v).match(/[A-Za-z_]\w*/g) ?? [];
  for (const [i, c] of cmds.entries()) {
    pos.set(c, i);
    if (topLevel(c) && !['&&', '||', '|', '&'].includes(c.sep) && !['|', '&'].includes(cmds[i + 1]?.sep)) plain.add(c);
    for (const [k, v] of Object.entries(c.env ?? {})) {
      for (const n of names(k)) { if (!once.has(n)) onceCmd.set(n, c); once.set(n, once.has(n) || /[*?[{(]/.test(String(v)) ? null : String(v)); if (c.argv?.length) scoped.add(n); }
    }
    const n = commandName(c.argv?.[0] ?? '');
    if (WRITES_ALL.has(n)) { all = true; allCmds.push(c); }
    else if (WRITES_NAMES.has(n) || (n === 'printf' && c.argv.some((w) => /^-v/.test(w)))) for (const w of c.argv.slice(1)) for (const x of names(w)) blocked.add(x);
  }
  // (linear on a long line: a name starts only where a word does, after a non-word character, and a subscript is read up to 1000 characters; a longer one makes every name unknown)
  // (a match ends at an `=`: nothing after the last one is read, and a line with none is not scanned, so a long run of `a[` with no `]` costs one pass, not 1000 characters per `[`)
  for (const m of text.slice(0, text.lastIndexOf('=') + 1).matchAll(/\$\{!?([A-Za-z_]\w*)(?:\[[^\]]{0,1000}\])?:{0,2}=|(?<!\w)([A-Za-z_]\w*)(?:\[[^\]]{0,1000}\])?\+=/g)) blocked.add(m[1] ?? m[2]);
  if (/\w\[[^\]]{1001}/.test(text)) scanAll = true;
  const arith = text.indexOf('(('); // (linear: some `((` with an `=` at least two characters after it; a regex over the whole line is quadratic on a long run of parentheses)
  if (arith >= 0 && text.lastIndexOf('=') > arith + 1) scanAll = true;
  return { all: all || scanAll, blocked, once, scoped, allCmds, scanAll, onceCmd, plain, pos };
}
// a plain NAME the environment holds: nothing on the line writes it, or exactly one plain assignment of a literal does (a command with `X=\"bash -c true\"; $X` runs the visible words)
// (`head`: the name is run as the program, so only the last path segment of its one assignment has to be literal: `NEW="$P/x/tool"; "$NEW" version`; text a runner runs needs the whole value literal)
const readableVar = (n, written, head = false) => !written.all && !written.blocked.has(n) && (!written.once.has(n) || (written.once.get(n) !== null && !/[$`]/.test(head ? programTail(written.once.get(n)) : written.once.get(n))));
// the expansions of arithmetic (`$(( $(date +%s) - 3 ))`) are read by the parser as commands whose head is a substitution: no program (the word counts only when every place it stands on the line is inside one)
function arithRegions(text) {
  const out = [];
  for (let i = text.indexOf('(('); i >= 0 && out.length < 50; i = text.indexOf('((', i + 2)) {
    let depth = 0;
    let j = i;
    for (; j < text.length && j < i + 4000; j += 1) { if (text[j] === '(') depth += 1; else if (text[j] === ')') { depth -= 1; if (depth === 0) break; } }
    out.push(text.slice(i, j + 1));
  }
  return out;
}
const count = (text, w) => { let n = 0; for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + w.length)) n += 1; return n; };
const insideArith = (w, text, regions) => regions.length > 0 && w !== '' && count(text, w) === regions.reduce((n, r) => n + count(r, w), 0);
// a lookup of a literal program (`$(which node)`, `$(command -v node)`) names the program it finds
const LOOKUP = /^\$\(\s*(?:which|command\s+-v|type\s+-p)\s+([A-Za-z0-9_.+-]+)\s*\)$/;
// `exec {fd}>file`: the parser lists the named descriptor word as a command head
const FD_WORD = /^\{[A-Za-z_]\w*(?:\[[^\]]*\])?\}$/;
// a word the program name cannot be read from: its last path segment holds an expansion, a replace token or brace, or is a plain $NAME the line can write
// (a lone-backtick or `${${…` filler is a syntax error or empty substitutions: it runs nothing; a brace is an expansion only with a comma or `..` (`u{E9}` is a literal word; `{}` is find's replace token and stays unreadable); a glued group of digits or with a space, `print(1)`,
// `foo(bash ok.sh)` (the parser reads the body as commands of their own), cannot spell a name; the `e:$X:` word of a zsh glob qualifier is the code `$X`, which the line lists as a command of its own)
const FILLER = /^(?:`+|(?:\$\{)+)$/;
const GLUED_GROUP = /\((?:[^A-Za-z()|~^#@*?[\]$`{}]*|[^()|~^#@*?[\]$`{}\s]*\s[^()|~^#@*?[\]$`{}]*)\)$/;
// the program a readable-by-rule head word names: the operand of a lookup, or the last path segment of a `${NAME:-default}` default (judged by the name checks like a written word)
const namedProgram = (w) => {
  const t = programTail(String(w));
  const m = LOOKUP.exec(t) ?? PLAIN_VAR.exec(t);
  const name = m ? (LOOKUP.test(t) ? m[1] : m[3]) : undefined;
  return name ? name.split('/').pop() : '';
};
const unreadableWord = (w, written) => {
  if (FILLER.test(String(w))) return false;
  const t0 = programTail(String(w));
  if (LOOKUP.test(t0)) return false;
  const t = t0.replace(/^e:(.*):$/, '$1').replace(GLUED_GROUP, '');
  const m = PLAIN_VAR.exec(t);
  if (m) return !readableVar(m[1] ?? m[2], written, true);
  if (FD_WORD.test(t)) return false;
  return /[$`()]/.test(t) || /\{[^{}]*(?:,|\.\.)|\{\}/.test(t) || (t === '' && /[$`]/.test(w));
};
// the text a runner runs (eval, a shell's -c script): literal, or with plain readable $NAME expansions only, none of them first (`bash -c "$X"` is a whole command line from outside)
const readableText = (c, w, written) => c.litWords?.has(w) === true || (!/^\s*[$`]/.test(w) && !/[$`]/.test(String(w).replace(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g, (m, x, y) => (readableVar(x ?? y, written) ? '' : m))));
// stdin text that is not on the line: a pipe, a here-string with an expansion, a process substitution or a descriptor, or a descriptor the line opens or rewires anywhere (R14-B3, F1, F2, F3: one line-level rule).
// A stdin-reading shell (or a `source` / `.` of a path that is not plain) is readable only when (a) its own stdin is a literal here-doc / here-string or a plain `< path` and (b) nothing on the WHOLE line opens or rewires
// a descriptor from hidden text: a process substitution in any redirect, an `exec` (also after `builtin` / `command`) carrying an input redirect, `<&`, `<>`, or an unreadable redirect on a group / loop closer (`} <`, `done <`).
// (R15-B1: a redirect is classed by the descriptor it feeds, not by its op text: `0>&3`, `0<&3`, `<&3`, `0<>x`, `< x` all feed fd 0)
const destFd = (r) => r.fd ?? (String(r.op).startsWith('<') ? 0 : 1);
const stdinFd = (r) => destFd(r) === 0;
// a path through a descriptor (`/dev/fd/3`, `/dev/stdin`, `../../dev/tcp/h/80`, `/proc/self/fd/0`, `/proc/<pid>/fd/N`, `/proc/self/task/<x>/fd/N`) can hold text the line does not: judged by its segments after normalizing, wherever the path starts
const DEV_DESCRIPTORS = new Set(['fd', 'stdin', 'stdout', 'stderr', 'tcp', 'udp']);
const stdinDescriptorTarget = (t) => {
  const segs = path.posix.normalize(String(t).replace(/^(['"])(.*)\1$/, '$2')).split('/');
  return segs.some((g, i) => (g === 'dev' && DEV_DESCRIPTORS.has(segs[i + 1])) || (g === 'proc' && /^(?:\d+|self|thread-self)$/.test(segs[i + 1] ?? '') && (segs[i + 2] === 'fd' || (segs[i + 2] === 'task' && segs[i + 4] === 'fd'))));
};
// a `source` operand that is a lone `$NAME` / `${NAME}` the line writes (the operand is read before the sourced file runs, in the line's own order of assignments: R16 only the source operand still reads a value, a stdin target never does):
// the path ONE plain literal assignment gives it, a string; null when it cannot be read that way (written another way, set twice, by a command's own prefix or by eval / source / trap); undefined when the name is not written on the line (the environment's, like a program name)
const LONE_VAR = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/;
const sourceVarValue = (w, written, self) => {
  const m = LONE_VAR.exec(w);
  if (!m || !written) return undefined;
  const n = m[1] ?? m[2];
  if (!written.once.has(n) && !written.blocked.has(n)) return undefined;
  const v = written.once.get(n);
  const anyName = written.scanAll || written.allCmds.some((c) => c !== self); // (that `source` command alone does not write the name before it is read)
  if (anyName || written.blocked.has(n) || written.scoped.has(n) || typeof v !== 'string') return null;
  // (R17-B2: the value counts only when that one assignment runs before this `source`, both plain top-level commands; `source "$X"; X=f.sh` reads the incoming value, like a bare `source $X`.
  // A `source` or an assignment in a function, group, loop, branch, pipeline or the background has no known order: unreadable)
  const a = written.onceCmd.get(n);
  if (!written.plain.has(a) || !written.plain.has(self)) return null;
  return written.pos.get(a) < written.pos.get(self) ? v : undefined;
};
// a file a shell reads (a `< path` target, a `source` operand) is a plain literal path: no descriptor segment, no glob, brace, backslash or quote game, no process substitution, no expansion
// (R16: no variable is resolved. A `< path` target (`stdin`) is judged whole: any expansion makes it unreadable; a `source` operand may hold an expansion, or a glob (`source s*.sh`), while nothing on the line can hand it a descriptor (`hidden`))
const readFileUnreadable = (t, hidden, stdin = true, written = undefined, self = null) => {
  const w = String(t ?? '').replace(/^(['"])(.*)\1$/, '$2');
  if (/^<\(/.test(w) || stdinDescriptorTarget(w)) return true;
  const v = stdin ? undefined : sourceVarValue(w, written, self);
  if (v !== undefined) return v === null || /[$`]/.test(v) || readFileUnreadable(v, false, false);
  if (/[*?[\]\\'"]|\{/.test(w.replace(/\$\{(?=[A-Za-z_]\w*\})/g, '$').replace(/(\$[A-Za-z_]\w*)\}/g, '$1'))) return stdin || hidden;
  return (stdin || hidden) && /[$`]/.test(w);
};
const stdinRedirectReadable = (r) => r.op === '<<' || (r.op === '<<<' && !/[$`]/.test(String(r.target ?? ''))) || (r.op === '<' && !readFileUnreadable(r.target, false, true));
// the index of the program in an argv after `builtin` / `command` (with their options)
const afterBuiltins = (argv) => { let at = 0; while (at < argv.length - 1 && ['builtin', 'command'].includes(commandName(argv[at]))) { at += 1; while (/^-/.test(argv[at] ?? '') && at < argv.length - 1) at += 1; } return at; };
const execCommand = (c) => { const argv = skipAssignments(c.argv ?? []); return argv.length > 0 && commandName(argv[afterBuiltins(argv)]) === 'exec'; };
const closesFd = (r) => /^[<>]&$/.test(String(r.op)) && /^&?-$/.test(String(r.target ?? ''));
// a redirect that opens or duplicates a descriptor from something other than a plain literal file (R15-B1, F1): a process substitution, `<>`, a duplicate that reads (`<&`, or any duplicate onto fd 0), or ANY redirect, in any direction,
// whose target has a descriptor or socket segment (`exec 3>/dev/tcp/h/80` leaves fd 3 readable)
const opensDescriptor = (r) => /^<\(/.test(String(r.target ?? '')) || r.op === '<>'
  || (/^[<>]&$/.test(String(r.op)) && !closesFd(r) && (r.op === '<&' || stdinFd(r)))
  || (!['<<', '<<<'].includes(r.op) && stdinDescriptorTarget(String(r.target ?? '')));
// (R16 / R17: a redirect whose target holds an expansion (`$`, a backtick, or a leading unquoted `~`) opens a descriptor the line does not show: no variable is resolved. It counts only where it can reach code the guard judges:
// on a command that passes its descriptors down (`exec`, `eval`, a shell / `source` / `.`, a group / subshell / loop closer with no argv, a call to a function the line defines, also through `builtin` / `command` / `time` / `nohup` / `env`),
// or on ANY command when it opens fd 0 or an fd of 3 or more, in either direction. A plain fd 1 / fd 2 redirect on an ordinary command (`awk ... > "$out"`, `2> "$err"`, `&> "$log"`) is only an output file)
const expandedTarget = (r) => !['<<', '<<<'].includes(r.op) && !closesFd(r) && /^~|[$`]/.test(String(r.target ?? ''));
const WRAPPERS = new Set(['builtin', 'command', 'time', 'nohup', 'env', 'nice']);
// (R18: a function is looked up by the word as written: `commandName` lowercases, `fns` holds the raw name, and a function named like a wrapper (`nice() {...}; nice > "$X"`) is the function, not the wrapper.
// A command word holding an expansion (`$g`, a backtick, a leading `~`) may name a function the line defines, or be exec / eval / source / a shell: it counts as passing descriptors down, whether or not the line defines a function)
const rawWord = (w) => String(w ?? '').replace(/^(['"])(.*)\1$/, '$2');
const calledFn = (w, fns) => fns instanceof Set && fns.size > 0 && (fns.has(rawWord(w)) || fns.has(rawWord(w).split(/[\\/]/).pop()));
const expandedWord = (w) => /^~|[$`]/.test(String(w ?? ''));
// (R19-B1: a command word holding `$` or a backtick may be a shell (`runner=bash; "$runner" < "$INPUT"`); a `~` word is always a file path)
const possibleShell = (w) => /[$`]/.test(String(w ?? ''));
// (a lone `$NAME` the line sets once to a single plain program that starts no other program (`Q=jq; cat q.sql | $Q .`) is that program: not a shell, its stdin is data)
const STARTS_PROGRAMS = new Set(['exec', 'eval', 'source', '.', 'find', 'tmux', 'watch', 'trap', 'cmd', 'pwsh', 'powershell', 'iex', 'invoke-expression', 'start', 'start-process', 'saps']);
// (the assignment is a plain top-level command before the current command, which is itself top-level, a pipeline stage allowed: `"$Q" < "$F"; Q=jq` reads the incoming Q)
const namedNonShell = (argv, written, c) => {
  const m = LONE_VAR.exec(rawWord(argv[0]));
  const v = m ? written.once.get(m[1] ?? m[2]) : undefined;
  const a = m ? written.onceCmd.get(m[1] ?? m[2]) : undefined;
  const n = typeof v === 'string' && /^[\w./+-]+$/.test(v) && written.plain.has(a) && topLevel(c) && written.pos.get(a) < written.pos.get(c) ? commandName(v) : '';
  return n !== '' && !written.all && !written.blocked.has(m[1] ?? m[2]) && !written.scoped.has(m[1] ?? m[2]) && !SHELLS.has(n) && !STARTS_PROGRAMS.has(n) && !WRAPPER_NAMES.includes(n) && !argv.slice(1).some((w) => SHELLS.has(commandName(w)));
};
const passesDescriptors = (c, fns) => {
  if (!skipAssignments(c.argv ?? []).length) return true;
  return [skipAssignments(c.argv ?? []), typedWords(c)].some((argv) => {
    let at = 0;
    for (let i = 0; i < 8 && at < argv.length; i += 1) {
      if (calledFn(argv[at], fns) || expandedWord(argv[at])) return true;
      const n = commandName(argv[at]);
      if (!WRAPPERS.has(n)) break;
      at += 1;
      while (at < argv.length && (/^-/.test(argv[at]) || (n === 'env' && /^[A-Za-z_]\w*=/.test(argv[at])))) at += 1;
    }
    const n = commandName(argv[at] ?? '');
    return n === 'exec' || n === 'eval' || n === 'source' || n === '.' || SHELLS.has(n) || calledFn(argv[at], fns) || expandedWord(argv[at]) || launchesShell(c);
  });
};
const reachesHiddenFd = (r, c, fns) => expandedTarget(r) && (destFd(r) === 0 || destFd(r) >= 3 || passesDescriptors(c, fns));
// (#1238: an OUTPUT redirect of fd 1 / 2 onto the process's own stdout / stderr, spelled exactly `/dev/stdout`, `/dev/stderr`, `/dev/fd/1` or `/dev/fd/2`, on a plain simple command, closes when that command exits: no later shell can reach it.
// Not on `exec` (it stays open), a shell / `source` / `.` or anything that passes descriptors down (a function the line defines, eval, an expanded word), a group / loop closer (no argv): there it keeps counting)
// (R1-B3: a named-descriptor redirect `{log}>f` stays open after the command, and the parser leaves its `{log}` word in argv after a `]]`: no exemption)
const NAMED_FD_WORD = /^\{[A-Za-z_]\w*(?:\[.*\])?\}$/s;
// (#1380: a named descriptor is an UNQUOTED `{name}` directly followed by `<`, `>` or `&>`: an argv `{word}` counts only when the command's raw text (line continuations removed) also shows the shape, so a quoted `'{log}'` argument keeps the exemption while quoted or glued `{x}<` text (markup, awk) never loses it; no raw text: the argv check alone)
const NAMED_FD_RAW = /(?<!\$)\{[A-Za-z_]\w*(?:\}[^\S\n]*(?:[<>]|&>)|\[)/;
// (#1418: the raw shape counts only at a `{` outside '…' and "…" (the argv word and the raw shape were two different quoted words in `echo '{log}' '<p>{name}</p>'`). A `{` after a quoted piece or with quoted
// subscript text (`{a['0']}>f`) is still unquoted. Unsure (a quote that never closes, `$'…'`, a substitution): the old whole-text test, so the shape counts.
// #1434: an unquoted `#` at a word start that the shell lexer also reads as a comment (shell-parse.mjs: none inside `${…}` or arithmetic; none after an escaped blank, `a\ #b` is one word) is skipped to the end of its line
// and the next line is read on: a real `{fd}>` before it or on a later line still counts. A `#` the scanner cannot judge (inside `${…}`, after `((` / `$[`, after an escaped blank) keeps the old whole-text test)
const NAMED_FD_AT = new RegExp(NAMED_FD_RAW.source, 'y');
export const unquotedNamedFd = (raw) => { // (exported for its own test rows)
  // (line continuations are removed, as the shell does; `cuts` keeps where each was, because a comment ends at its ORIGINAL newline: a trailing `\` does not continue it. #1440 R1-F3)
  const cuts = [];
  let removed = 0;
  const text = String(raw).replace(/\\\r?\n/g, (m, at) => { cuts.push(at - removed); removed += m.length; return ''; });
  let q = '';
  let arith = false; // a `((` or `$[` was seen outside quotes: arithmetic has no comments, and the scanner does not follow where it ends
  let escaped = -2; // the last character a `\` escaped
  const braces = []; // the quote state around each open `${`: its `}` closes only in that same state
  let lineStart = -1; // where the physical line after a comment's cut begins: a word start although the text before it is the comment's last character (#1440 R2-B2)
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (q === "'") { if (ch === "'") q = ''; continue; }
    if (ch === '\\' && text[i + 1] !== '{') { escaped = i + 1; i += 1; continue; }
    if (ch === '`' || (ch === '$' && (text[i + 1] === '(' || (q === '' && (text[i + 1] === "'" || text[i + 1] === '"'))))) return NAMED_FD_RAW.test(text);
    if (ch === '$' && text[i + 1] === '{') { braces.push(q); i += 1; continue; }
    if (ch === '}' && braces.length && braces.at(-1) === q) { braces.pop(); continue; }
    if (q === '"') { if (ch === '"') q = ''; continue; }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (ch === '$' && text[i + 1] === '[') { arith = true; continue; }
    if (ch === '(' && text[i + 1] === '(') { arith = true; continue; }
    if (ch === '#' && (i === 0 || i === lineStart || /[ \t\r\n]/.test(text[i - 1]))) { // (#1440 R1-B1: the lexer's own blanks, not JS `\s`: a no-break space, \v or \f keeps `label #1` one word)
      if (arith || braces.length || escaped === i - 1) return NAMED_FD_RAW.test(text);
      const end = text.indexOf('\n', i);
      const cut = cuts.find((c) => c > i && (end < 0 || c <= end));
      const stop = cut ?? end;
      if (stop < 0) break;
      if (cut !== undefined) lineStart = cut;
      i = stop - 1;
      continue;
    }
    if (ch === '{') { NAMED_FD_AT.lastIndex = i; if (NAMED_FD_AT.test(text)) return true; }
  }
  return (q !== '' || braces.length > 0) && NAMED_FD_RAW.test(text);
};
const namesDescriptor = (c) => (c.argv ?? []).some((w) => NAMED_FD_WORD.test(w)) && (!c.raw || unquotedNamedFd(String(c.raw)));
const OWN_OUTPUT_TARGETS = new Set(['/dev/stdout', '/dev/stderr', '/dev/fd/1', '/dev/fd/2']);
const ownOutputRedirect = (r, c, fns) => ['>', '>>', '>|', '&>', '&>>'].includes(r.op) && (destFd(r) === 1 || destFd(r) === 2) && OWN_OUTPUT_TARGETS.has(String(r.target ?? ''))
  && skipAssignments(c.argv ?? []).length > 0 && !namesDescriptor(c) && !execCommand(c) && !launchesShell(c) && !passesDescriptors(c, fns);
const opensHiddenDescriptor = (r, c, fns) => opensDescriptor(r) && !ownOutputRedirect(r, c, fns);
const cmdOpensHiddenFd = (c, fns) => (c.redirects ?? []).some((r) => opensHiddenDescriptor(r, c, fns)
  || reachesHiddenFd(r, c, fns)
  || (execCommand(c) && String(r.op).startsWith('<') && !closesFd(r) && !(r.op === '<' && (r.target === '/dev/null' || (r.fd >= 3 && stdinRedirectReadable(r))))) // (`exec 3< x.sh` opens a plain file the line names, `exec < /dev/null` reads nothing; fd 0 or anything else is rewired text)
  || (!c.argv?.length && stdinFd(r) && !stdinRedirectReadable(r)));
const outputOnlyHidden = (c, fns) => cmdOpensHiddenFd(c, fns) && !(c.redirects ?? []).some((r) => opensHiddenDescriptor(r, c, fns) || (expandedTarget(r) && (destFd(r) === 0 || destFd(r) >= 3 || String(r.op).startsWith('<'))));
// the separators that pipe (`|`, `|&`), exactly: `||` joins by exit status and feeds nothing (shell-parse.mjs `piped`)
const PIPE_SEP = /^\|&?$/;
const hiddenFdCache = new WeakMap();
const lineOpensHiddenFd = (cmds) => {
  let v = hiddenFdCache.get(cmds);
  if (v === undefined) { v = cmds.some((c) => cmdOpensHiddenFd(c, cmds.fns)); hiddenFdCache.set(cmds, v); }
  return v;
};
// a command that runs a shell or a `source` / `.` (also after `builtin` / `command` / `exec`, or typed through a wrapper the parser unwrapped)
const launchesShell = (c, literalOnly = false) => [skipAssignments(c.argv ?? []), typedWords(c)].some((argv) => {
  if (!argv.length) return false;
  let at = afterBuiltins(argv);
  if (commandName(argv[at]) === 'exec') { at += 1; while (/^-/.test(argv[at] ?? '')) at += argv[at] === '-a' ? 2 : 1; }
  const n = commandName(argv[at] ?? '');
  return SHELLS.has(n) || n === 'source' || n === '.' || (!literalOnly && possibleShell(argv[at]));
});
// R14 (controller): once the line opens a hidden descriptor ANYWHERE (also in the commands the guard reparses from literal `eval` / `-c` text), any shell, `source` or `.` on the line may reach it through a path
// (a symlink to /dev/fd): refused whatever its operand. A shell is judged by the descriptors opened outside its own `-c` text. The parser already lists the commands of a literal `-c` / eval text in `cmds`: each is counted
// once there (`total`); the reparse only tells how many of them a shell's own text holds (`own`). Where a text cannot be reparsed, `exec` together with a `<` in it counts as hidden (and outside).
function hiddenFdWithShell(cmds, reparse) {
  let total = 0;
  const shells = []; // [hidden descriptors opened inside the shell's own -c text]
  let seen = 0;
  const walk = (list, depth, outer) => {
    let inside = 0;
    const fns = new Set([...(outer ?? []), ...(list.fns ?? [])]);
    for (const c of list) {
      seen += 1;
      let own = 0;
      if (cmdOpensHiddenFd(c, fns)) { if (depth === 0) total += 1; inside += 1; }
      if (c.argv?.length && seen < 400) {
        const argv = skipAssignments(c.argv);
        const name = commandName(argv[0]);
        const texts = [];
        if (name === 'eval') texts.push(argv.slice(1).join(' '));
        else if (expandedWord(argv[0])) texts.push(argv.slice(1).join(' '), ...argv.slice(1)); // (a command word that is an expansion may be `eval` or a shell given `-c` text: its words are read like eval text)
        else if (SHELLS.has(name)) { const r = shellInvocation(argv); for (const q of [r, ...(r.alt ? [r.alt] : [])]) if (q.kind === 'script') texts.push(q.text); }
        for (const t of texts) {
          const inner = reparse && depth < 3 ? reparse(String(t)) : null;
          if (!inner || inner.truncated || inner.undecidable) { if (/\bexec\b/.test(t) && String(t).includes('<')) total += 1; continue; }
          own += walk(inner, depth + 1, fns);
        }
        inside += own;
      }
      // (a variable command word is a possible shell, but its own redirects to an expanded OUTPUT file (`"$NODE" x.js > "$LOG"`) are no descriptor it can read)
      if (launchesShell(c)) shells.push(own + (depth === 0 && !launchesShell(c, true) && outputOnlyHidden(c, fns) ? 1 : 0));
    }
    return inside;
  };
  walk(cmds, 0, null);
  return shells.some((own) => total - own > 0);
}
// R21-B1: a shell with no stdin redirect of its own reads the stdin of the nearest construct around it (a group, subshell, loop, if / case body, a function body through its calls), judged like a shell's own: a pipe into the
// construct (the `up` level's operator is `|` or `|&`, a fallback `||` inside it feeds nothing but the pipe still reaches the shell) or a redirect on its closer that is not a plain literal file or a literal here-doc / here-string.
// A redirect on a closer is a command of no words: for a group, loop or `if` / `case` its raw text starts with the closing keyword; for a subshell it is the empty command that follows the subshell's last command (a lone `< f`
// looks the same), so a readable one never ends the walk there (fail closed), an unreadable one refuses.
const CLOSER_RAW = /^(?:\}|done|fi|esac)(?![\w-])/;
const closerCache = new WeakMap();
const closersOf = (cmds) => {
  let m = closerCache.get(cmds);
  if (m !== undefined) return m;
  m = new Map();
  const add = (e, d, sub) => { const l = m.get(e); if (l) l.ins.push(...(d.redirects ?? []).filter(stdinFd)); else m.set(e, { sub, ins: (d.redirects ?? []).filter(stdinFd) }); };
  for (let i = 0; i < cmds.length; i += 1) {
    const d = cmds[i];
    if (d.argv?.length || !(d.redirects ?? []).some(stdinFd)) continue;
    const up = d.up ?? [];
    if (CLOSER_RAW.test(String(d.raw ?? ''))) { if (up.length) add(up[up.length - 1], d, false); continue; }
    const pu = i > 0 ? cmds[i - 1].up ?? [] : [];
    if (pu.length > up.length && pu[up.length]?.kind === 'sub' && up.every((u, k) => u === pu[k])) add(pu[up.length], d, true);
  }
  closerCache.set(cmds, m);
  return m;
};
// the shell or eval command whose text holds `c` at level k of its `up` chain: the nearest earlier command one level out
const holderOf = (c, k, cmds) => {
  const up = c.up ?? [];
  const want = up.slice(0, k).filter((u) => u.kind === 'sub' || u.kind === 'text').length;
  for (let j = cmds.indexOf(c) - 1; j >= 0; j -= 1) {
    const d = cmds[j];
    if (d.argv?.length && d.depth === want && (d.up ?? []).length === k && up.slice(0, k).every((u, m) => u === d.up[m]) && (launchesShell(d) || commandName(skipAssignments(d.argv)[0]) === 'eval')) return d;
  }
  return undefined;
};
// whether a construct (or holder command) is itself the target of a pipe: its `sep` is a pipe and was not merely inherited from the construct around it (the first command inside a group carries the group's own `sep`,
// so the inner group of `cat f | { { bash; } < x; }` shows `|` too: it is inherited when no command of the parent comes before the construct's first command)
const pipedItself = (sepOwner, first, parent, cmds) => PIPE_SEP.test(sepOwner.sep ?? '') && !(parent && !cmds.slice(0, cmds.indexOf(first)).some((d) => (d.up ?? []).includes(parent)));
const stdinInherited = (c, cmds, seen = new Set()) => {
  if (seen.has(c)) return false;
  seen.add(c);
  const up = c.up ?? [];
  const closers = closersOf(cmds);
  // (a `-c` / eval text level (kind `text`) inherits its holder command's stdin: the holder is judged below. A substitution (`$( )`, `<( )`, `>( )`, all kind `sub`) is a level like a subshell: `cat x.sh | tee >(bash)` feeds a pipe to a shell)
  for (let k = up.length - 1; k >= 0; k -= 1) {
    if (up[k].kind === 'text') {
      const h = holderOf(c, k, cmds);
      // (R24-B2: holderOf is a heuristic (the nearest earlier shell or eval at this level): only a holder the parser proves holds THIS text level, by the level object itself, may end the walk with its redirect; any other falls back to the pipe check and outward)
      const own = h?.holds?.[k] === up[k] ? (h.redirects ?? []).filter(stdinFd) : [];
      // (R23-B1: zsh's MULTIOS merges a pipe with a redirect only on the SAME command: the holder's own pipe plus its readable `< file` both feed it, but a readable `< file` with no pipe on the holder replaces everything outside)
      if (own.length) return !own.every((r) => stdinRedirectReadable(r)) || pipedItself(h, h, up[k - 1], cmds);
    }
    const cl = closers.get(up[k]);
    if (cl) {
      if (!cl.ins.every((r) => stdinRedirectReadable(r))) return true;
      if (!cl.sub && up[k].fn !== true) return pipedItself(up[k], cmds.find((d) => (d.up ?? []).includes(up[k])), up[k - 1], cmds); // (R23-B1: MULTIOS feeds the construct's own pipe AND its `< file`; a readable one with no pipe on the construct replaces the stdin it inherits and ends the walk; R24-B1: never at a function body, whose redirect applies to every call and not to a pipe into the call: the call check below judges that)
    }
    if (PIPE_SEP.test(up[k].sep ?? '')) return true;
  }
  if (c.ctl?.fn !== true) return false;
  // a function body reads the stdin of each call: a call (also a variable command word, which may name it) with a pipe into it, or an unreadable stdin of its own
  return cmds.some((d) => {
    const argv = skipAssignments(d.argv ?? []);
    if (!argv.length || d === c || !(calledFn(argv[0], cmds.fns) || expandedWord(argv[0]))) return false;
    const own = (d.redirects ?? []).filter(stdinFd);
    return own.length ? !own.every((r) => stdinRedirectReadable(r)) || PIPE_SEP.test(d.sep ?? '') : PIPE_SEP.test(d.sep ?? '') || stdinInherited(d, cmds, seen);
  });
};
const stdinTextUnreadable = (c, cmds = [], raw = '') => {
  if (raw.includes('<>&')) return true; // (the parser lists `<>&3` as a background command of its own)
  if (lineOpensHiddenFd(cmds)) return true;
  const into = (c.redirects ?? []).filter(stdinFd);
  const piped = pipedItself(c, c, (c.up ?? []).at(-1), cmds); // (a first command in a group carries the group's `sep`: that pipe is judged by the walk, at the group's level)
  if (into.length) return !into.every((r) => stdinRedirectReadable(r)) || piped; // (R22-B1: under MULTIOS a pipe into the shell and its own `< file` both feed it)
  return piped || stdinInherited(c, cmds);
};
// Env-printing tools (owner decision 2026-11-24, "allow known env tools only"): the one exception to rule (3). Text one of them prints (each optionally through grep / cut / head / tail with literal words) may be
// eval'd, sourced (`source <(…)`, `. <(…)`) or piped to a plain bash / sh / zsh, and only on a line that names no psql family program anywhere.
// (#1218: `brew` is the bare word or one of Homebrew's four fixed install paths, exactly: never any other path, which could be any file named brew)
const ENV_TOOLS = [/^supabase status -o env(?: --?[\w-]+(?:=[\w./-]+)?)*$/, /^(?:brew|\/opt\/homebrew\/bin\/brew|\/usr\/local\/bin\/brew|\/home\/linuxbrew\/\.linuxbrew\/bin\/brew) shellenv(?: (?:bash|zsh|sh|fish|csh|tcsh|ksh))?$/, /^ssh-agent(?: -[A-Za-z])*$/, /^direnv export [a-z]+$/, /^fnm env(?: --[\w-]+(?:=[\w./-]+)?)*$/, /^(?:pyenv|rbenv) init -$/];
const ENV_FILTERS = new Set(['grep', 'cut', 'head', 'tail']);
// the stages of a command text as word lists, or null when anything in it is not literal (an expansion, a redirect, a list operator, a glob character outside quotes)
function literalStages(text) {
  const stages = [[]];
  let word = null;
  const end = () => { if (word !== null) { stages.at(-1).push(word); word = null; } };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const e = text.indexOf(ch, i + 1);
      if (e < 0 || (ch === '"' && /[$`\\]/.test(text.slice(i + 1, e)))) return null;
      word = (word ?? '') + text.slice(i + 1, e);
      i = e;
    } else if (ch === '|') {
      end();
      if (!stages.at(-1).length || text[i + 1] === '|') return null;
      stages.push([]);
    } else if (/\s/.test(ch)) {
      if (ch === '\n') return null;
      end();
    } else if (/[$`\\;&<>(){}*?[\]~!#]/.test(ch)) return null;
    else word = (word ?? '') + ch;
  }
  end();
  return stages.every((s) => s.length) ? stages : null;
}
// a filter reads the tool's output only when its words are options (and grep's one pattern): a file operand makes it read that file (`head -n 1 f.txt`), and `grep -r` with none reads the folder
const FILTER_VALUE = { grep: 'efmABC', cut: 'dfcb', head: 'nc', tail: 'nc' };
// the long options a filter may carry (exact names; GNU abbreviations and every other long option are refused): `flag` takes no value, `value` takes one (`--opt=V` or the next word), `pattern` is a value that is grep's pattern
// (the next word is then a file), `opt` takes a value only in the `=` form
const FILTER_LONG = {
  grep: { flag: 'extended-regexp fixed-strings basic-regexp perl-regexp ignore-case no-ignore-case word-regexp line-regexp invert-match count only-matching quiet silent no-messages line-number no-filename null text initial-tab byte-offset line-buffered null-data', value: 'max-count after-context before-context context binary-files', pattern: 'regexp file', opt: 'color colour' },
  cut: { flag: 'complement only-delimited zero-terminated', value: 'bytes characters fields delimiter', pattern: '', opt: '' },
  head: { flag: 'quiet silent verbose zero-terminated', value: 'lines bytes', pattern: '', opt: '' },
  tail: { flag: 'quiet silent verbose zero-terminated retry', value: 'lines bytes pid sleep-interval max-unchanged-stats', pattern: '', opt: 'follow' },
};
function filterReadsStdin(s) {
  const values = FILTER_VALUE[s[0]];
  let operands = 0;
  let patterns = s[0] === 'grep' ? 1 : 0;
  for (let i = 1; i < s.length; i += 1) {
    const w = s[i];
    if (w === '-') { if (s[0] === 'grep' && operands < patterns) operands += 1; continue; } // (grep's first operand is its pattern, `-` included; any other `-` is stdin)
    if (w === '--') return false;
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq < 0 ? w.slice(2) : w.slice(2, eq);
      const t = FILTER_LONG[s[0]];
      const has = (kind) => t[kind].split(' ').includes(name);
      if (has('pattern')) patterns = 0;
      if (has('pattern') || has('value')) { if (eq < 0) i += 1; } else if (!(has('opt') || (has('flag') && eq < 0))) return false;
      continue;
    }
    if (w.startsWith('-')) {
      for (let k = 1; k < w.length; k += 1) {
        if (s[0] === 'grep' && /[rRH]/.test(w[k])) return false; // (-r / -R read files; -H prefixes a file name, which --label would let the caller choose)
        if (!values.includes(w[k])) continue;
        if (w[k] === 'e' || w[k] === 'f') patterns = 0; // (the pattern is the option's value)
        if (k === w.length - 1) i += 1; // (a separate value word)
        break;
      }
      continue;
    }
    operands += 1;
  }
  return operands <= patterns;
}
// (R1-B1: the tool's words are matched joined, so one quoted word holding a space (a file named `brew shellenv`) is refused. R1-F1: a stage whose program word is a function the line defines is not the tool)
// (R2-F1: a name rebound on the line by `alias`, `hash`, `enable`, `unhash`..., or a zsh table assignment (`functions[brew]=…`): the exception's `eval` / `source` / `.` / `trap` are not rebinding commands)
const NOT_REBINDING = new Set(['eval', 'source', '.', 'trap']);
const rebindsNames = (cmds) => (cmds ?? []).some((c) => {
  const argv = skipAssignments(c.argv ?? []);
  const names = argv.length > 0 ? [commandName(argv[afterBuiltins(argv)]), commandName(argv[0])] : [];
  if (argv.length === 2 && argv[0] === 'hash' && argv[1] === '-r') return Object.keys(c.env ?? {}).some((k) => REDEF_TABLE.test(k)); // (R3-B1: `hash -r` alone only empties the lookup cache)
  // (R3-B2: a table name as a plain operand counts only on a command that writes names (`read -A aliases`, `typeset functions`); `name[…]=` / `name=` count on any command)
  const optEnd = (c.argv ?? []).findIndex((a) => a === '--' && c.litWords?.has(a));
  const optionWords = optEnd < 0 ? (c.argv ?? []) : c.argv.slice(0, optEnd);
  const tableWord = (w) => REDEF_TABLE.test(w) && (/[[=]/.test(w) || names.some((n) => WRITES_NAMES.has(n)) || (names.includes('set') && optionWords.some((a) => /^[-+][a-zA-Z]*A/.test(a) || !c.litWords?.has(a)))); // (R4-B1: `set -A` / `set +A` writes an array or table; R5-F1: so may a word the parser cannot read as literal, e.g. `set $o commands …`; R6-B1: only words before a literal `--` are options)
  return names.some((n) => REDEF_CMDS.has(n) && !NOT_REBINDING.has(n)) || (c.argv ?? []).some(tableWord) || Object.keys(c.env ?? {}).some((k) => REDEF_TABLE.test(k));
});
const envStages = (stages, cmds) => stages !== null && stages[0].every((w) => !/\s/.test(w)) && ENV_TOOLS.some((re) => re.test(stages[0].join(' '))) && stages.slice(1).every((s) => ENV_FILTERS.has(s[0]) && filterReadsStdin(s))
  && !stages.some((s) => calledFn(s[0], cmds?.fns)) && !rebindsNames(cmds);
// `$(TOOL …)` / `<(TOOL …)` as one word
const envWord = (w, open, cmds) => w.startsWith(open) && w.endsWith(')') && envStages(literalStages(w.slice(open.length, -1)), cmds);
// `TOOL … | bash`: the plain shell's stdin is a pipe whose stages (same depth, all literal, no redirect or assignment) are an env tool and filters only
function envPipedShell(cmds, c) {
  const typed = typedWords(c); // (a wrapper the parser unwrapped, `sudo bash`, is not a plain shell)
  if (c.argv.length !== 1 || typed.length !== 1 || !['bash', 'sh', 'zsh'].includes(typed[0]) || (c.redirects ?? []).some(stdinFd)) return false; // (the shell applies its own stdin redirect after the pipe: the pipe is then not what it reads)
  const stages = [];
  let at = cmds.indexOf(c);
  for (let cur = c; PIPE_SEP.test(cur.sep ?? ''); cur = cmds[at]) {
    at -= 1;
    const p = cmds[at];
    if (!p?.argv?.length || typedWords(p).length !== p.argv.length || typedWords(p).some((w, k) => w !== p.argv[k]) || p.depth !== c.depth || p.redirects?.length || Object.keys(p.env ?? {}).length || !p.argv.every((w) => p.litWords?.has(w))) return false;
    stages.unshift(p.argv);
  }
  return stages.length > 0 && envStages(stages, cmds);
}
// #1114: a command head that is a `for` loop's own variable (`$v`, `${v}`, quoted or not) names one of the plain words the loop lists: `for v in a b; do $v --version; done` runs `a` or `b`.
// Read only when nothing else can give the name a value at that command (the header is its one binder, or the one working loop of #746 D, loopEpochName), the command stands in that loop's body, and every
// listed word is a plain literal that is no wrapper, shell, launcher or name-writing builtin. Each word is then judged as if it were written as the head (a clone of the command with the word in place).
// null: not readable, the head stays an unreadable program.
const LOOP_HEAD = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/;
const LOOP_PLAIN_WORD = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
// (the names a program-starting word is read under only by its literal spelling, NAME_DISPATCHED and STARTS_PROGRAMS: `find . -exec supabase db push \;`; the binders `printf -v` / zsh `print -v` and the zsh name binders)
const LOOP_HEAD_REFUSED = new Set([...WRAPPER_NAMES, ...SHELLS, ...WRITES_ALL, ...WRITES_NAMES, ...NAME_DISPATCHED, ...STARTS_PROGRAMS, ...ZSH_NAME_BINDERS, 'printf', 'print', 'exec', 'command', 'builtin', 'xargs', 'parallel', 'at', 'batch', 'crontab', 'alias', 'unalias', 'env', 'time', 'coproc', 'set', 'shopt', 'test', 'cd', 'pushd', 'popd', 'hash']);
const MAX_LOOP_HEAD_WORDS = 16;
const cloneOf = new WeakMap(); // (clone -> the parsed command it stands for: the caller's own per-command tables are keyed by that one)
export function loopHeadWords(c, cmds, str) {
  const m = LOOP_HEAD.exec(String(c.argv?.[0] ?? ''));
  if (!m || Object.keys(c.env ?? {}).length || cmds.truncated || cmds.ctlBroken || cmds.dynamicOther || cmds.undecidable || cmds.fns?.size > 0) return null;
  // (a head in single quotes or behind a backslash is the text `$v`, a program of that name, not the expansion; the parser shows both as `$v`, but marks only the expansion as not literal)
  if (c.litWords?.has(c.argv[0])) return null;
  // (where IFS may be set an unquoted value splits into other words: `IFS=-; for v in nice-supabase; do $v db push; done` runs `nice supabase db push`)
  if ([String(str), ...cmds.map((x) => String(x.raw ?? ''))].some((t) => /IFS/.test(t.replace(/['"\\]/g, '')))) return null;
  const k = m[1] ?? m[2];
  // (a command that gives the name a value without naming it: `read` REPLY, `getopts` OPTARG, `printf -v`, `$_` ... see implicitBindsOf)
  if (cmds.some((x) => isLoopHeaderOf(x, k) ? false : implicitBindsOf(x).includes(k))) return null;
  const headers = cmds.filter((x) => isLoopHeaderOf(x, k));
  let header;
  if (headers.length === 1) {
    // (the header alone binds k: take it out and nothing on the rest of the line writes the name, by a command, an assignment prefix or the text scans)
    const rest = writtenNames(cmds.filter((x) => x !== headers[0]), str);
    if (rest.all || rest.blocked.has(k) || rest.once.has(k)) return null;
    header = headers[0];
  } else {
    const epoch = headers.length > 1 ? loopEpochName(cmds, k, str, { tainted: false }) : null;
    if (!epoch) return null;
    header = cmds[epoch.site];
  }
  const id = header.loops?.[0];
  const inBody = id !== undefined && header.loops.length === 1 && header.ctl?.loop === true && header.depth === 0 && !header.ctl.fn && !header.ctl.trap && !(header.subWords?.size > 0)
    && c.loops?.length === 1 && c.loops[0] === id && c.depth === 0 && !c.ctl?.fn && !c.ctl?.trap && cmds.indexOf(c) > cmds.indexOf(header);
  if (!inBody) return null;
  const words = header.argv.slice(3);
  if (!words.length || words.length > MAX_LOOP_HEAD_WORDS || !words.every((w) => LOOP_PLAIN_WORD.test(w) && !/^\.+$/.test(w) && !LOOP_HEAD_REFUSED.has(commandName(w)))) return null;
  return [...new Set(words)];
}
// the readings of the line: each command with a words-list loop variable as its head stands as one clone per listed word (judged like the word written there); everything else as it is
function readingsOf(cmds, str) {
  return cmds.filter((c) => c.argv?.length).flatMap((c) => {
    const words = loopHeadWords(c, cmds, str);
    if (!words || (Array.isArray(c.typed) && (c.typed.length !== c.argv.length || c.typed.some((w, i) => w !== c.argv[i])))) return [c];
    return words.map((w) => {
      const argv = [w, ...c.argv.slice(1)];
      const own = { argv: { value: argv, enumerable: true }, raw: { value: String(c.raw ?? '').replace(/^(\s*(?:do\s+)?)"?\$(?:\{\w+\}|\w+)"?/, (_, lead) => `${lead}${w}`), enumerable: true } };
      if (Array.isArray(c.typed)) own.typed = { value: argv, enumerable: true };
      const clone = Object.create(c, own);
      cloneOf.set(clone, c);
      return clone;
    });
  });
}
// the parser leaves the assignment words of `time VAR=$X cmd arg` in front of the program: the head is `cmd`
const skipAssignments = (argv) => { let i = 0; while (i < argv.length && /^[A-Za-z_]\w*=/.test(argv[i])) i += 1; return i ? argv.slice(i) : argv; };
function unreadableProgramRefusal(cmds, reading, lineText, scanRaw, reparse) {
  const written = writtenNames(cmds, lineText);
  if (hiddenFdWithShell(cmds, reparse)) return UNREADABLE;
  const raw = String(scanRaw ?? '');
  const regions = arithRegions(raw);
  const lit = (c, w) => c.litWords?.has(w) === true;
  const text = (c, w) => readableText(c, w, written);
  const family = PG_TOKEN.test(lineText) || SDB_TEXT.test(lineText); // (an env tool's output may set PGHOST and the like: no exception on a line that names a family program)
  const envSubs = new Set(); // the `$(TOOL …)` words an eval takes: the parser also lists each as a command head
  for (const c of reading) {
    const argv = c.argv;
    if (commandName(argv[0]) === 'eval' && !family) for (const w of argv.slice(1)) if (envWord(w, '$(', cmds)) envSubs.add(w);
  }
  for (const c of reading) {
    const argv = skipAssignments(c.argv);
    if (!argv.length) continue;
    if (unreadableWord(argv[0], written) && !insideArith(argv[0], raw, regions) && !(envSubs.has(argv[0]) && argv.length === 1)) return UNREADABLE;
    const name = commandName(argv[0]);
    if (name === 'alias' && argv.slice(1).some((w) => !lit(c, w))) return UNREADABLE;
    if (name === 'eval' && argv.slice(1).some((w) => !text(c, w) && !envSubs.has(w))) return UNREADABLE;
    if (deferred(c) && stdinTextUnreadable(c, cmds, raw)) return UNREADABLE;
    // R19-B1: a command word holding an expansion may be a shell: its own stdin is judged like a shell's (a plain `< path`, a here-doc, a literal here-string; the line's hidden descriptors are counted with the shells)
    if (possibleShell(argv[0]) && !namedNonShell(argv, written, c) && ((c.redirects ?? []).filter(stdinFd).length ? !(c.redirects ?? []).filter(stdinFd).every(stdinRedirectReadable) || pipedItself(c, c, (c.up ?? []).at(-1), cmds) : pipedItself(c, c, (c.up ?? []).at(-1), cmds) || stdinInherited(c, cmds))) return UNREADABLE;
    // a `source` / `.` (also after `builtin` / `command`) of a descriptor path, or of a path that is not a plain literal, reads text the line may not hold
    const at = afterBuiltins(argv);
    if (['source', '.'].includes(commandName(argv[at]))) {
      const files = argv.slice(at + 1);
      const first = files[0] === '--' ? files[1] : files[0];
      const stdinOk = () => !stdinTextUnreadable(c, cmds, raw);
      const isStdin = (w) => /^\/dev\/stdin$/.test(path.posix.normalize(String(w))); // (`/dev/stdin` is the line's own stdin: seen when a plain `< file` feeds it)
      if (files.some((w) => stdinDescriptorTarget(w) && !(isStdin(w) && stdinOk()))) return UNREADABLE;
      if (first !== undefined && !/^[<=]\(/.test(first) && !isStdin(first) && readFileUnreadable(first, lineOpensHiddenFd(cmds), false, written, c)) return UNREADABLE;
    }
    if ((name === 'source' || name === '.' || SHELLS.has(name)) && argv.slice(1).some((w) => /^[<=]\(/.test(w) && !(!family && (name === 'source' || name === '.') && envWord(w, '<(', cmds)))) return UNREADABLE; // (a script that a process substitution prints is text the line does not hold)
    if (SHELLS.has(name)) {
      const r = shellInvocation(argv);
      for (const q of [r, ...(r.alt ? [r.alt] : [])]) {
        if (q.kind === 'script' && !text(c, q.text)) return UNREADABLE;
        if (q.kind === 'stdin' && stdinTextUnreadable(c, cmds, raw) && !(!family && envPipedShell(cmds, c))) return UNREADABLE;
      }
    }
    if (c.fan !== true) continue;
    // xargs / parallel start the program from text they read: a bare `xargs` runs echo; every other launcher line must name a literal program
    const fan = c.fanWords;
    if (fan === undefined) { if (name === 'xargs') continue; return UNREADABLE; }
    const parallel = commandName(fan[0]) === 'parallel';
    const words = parallel ? parallelProgram(fan) : argv;
    const tokens = parallel ? null : replaceTokens(fan.slice(0, Math.max(0, fan.length - argv.length))); // (xargs's own words only: the launched program's `-I` / `-i` options, `grep -ir`, `cp -ip`, are not replace options)
    const hasToken = (w) => (parallel ? /\{[^{}\s]*\}/.test(w) : [...tokens].some((t) => w.includes(t)));
    if (!words.length || wrapperWithoutProgram(words) || /[$`{}()]/.test(programTail(words[0])) || hasToken(words[0])) return UNREADABLE; // (a program a launcher starts takes no $NAME exception)
    if (SHELLS.has(commandName(words[0]))) {
      const r = shellInvocation(words);
      for (const q of [r, ...(r.alt ? [r.alt] : [])]) {
        if (q.kind !== 'script' || (parallel ? /[$`]/.test(q.text) : !text(c, q.text))) return UNREADABLE;
        // a replace token inside the script can stand for any program of its commands: their heads are read
        if (hasToken(q.text)) {
          const inner = reparse ? reparse(q.text) : null;
          if (!inner || inner.truncated || inner.undecidable || inner.some((ic) => ic.argv?.length && hasToken(ic.argv[0]))) return UNREADABLE;
        }
      }
    }
  }
  return null;
}

// -> reason | null
function pgFamilyRefusal(cmds, reading, scanRaw, lineText, wordsOf, io, reparse = null) {
  const unreadable = unreadableProgramRefusal(cmds, reading, lineText, scanRaw, reparse);
  if (unreadable) return unreadable;
  // a name split by empty quotes (`p''sql`) is not in the raw text but is in the words, so both the raw text and every reading's words are judged
  const feeds = reading.some((c) => deferred(c) || (stdinFed(c) && buildsProgram(c, () => true)));
  const seen = [lineText, ...reading.flatMap((c) => [c.argv.join('\n'), typedWords(c).join('\n'), wordsOf(c).join('\n')])].join('\n');
  // a quoted command string of a launcher the parser does not unwrap (kubectl exec … sh -c, gh codespace ssh), read with the guard's own parser
  const innerPg = (w) => { const bare = String(w).replace(/['"\\]/g, ''); if (!(PG_TOKEN.test(bare) || /pg/i.test(bare))) return false; const inner = reparse(String(w)); return !inner || inner.truncated || inner.undecidable ? laterPgWord(bare) : inner.some((ic) => ic.argv?.length && [ic.argv[0], typedWords(ic)[0] ?? ''].some((x) => pgWord(x) || globPg(x, 0))); };
  if (reparse && reading.some((c) => !pgDataOnly(c, true) && (runsProgram(c) || !dataOperands(c.argv)) && commandName(c.argv[0]) !== 'psql' && !isPipelineBin(c.argv) && c.argv.some((w, i) => i > 0 && /[\s'"\;&|]/.test(w) && !isInlineProgram(c.argv, i) && innerPg(w)))) return 'a quoted command string names a psql family program';
  // the text test misses a family program the parser unwrapped (a `pg_*` name that is not in the list, `timeout 30 pg_prove`): the command names are judged too
  // (a later word of a command that is not data-only is judged too, by its first token as a bare program name: `kubectl exec db -- /usr/bin/pg_repack -h x`, `ssh host 'pg_repack -h x'`; a file with an extension, `supabase/migrations/pg_cron.sql`, is no program name; a command whose operands are data, `git switch pg_repack`, `mkdir pg_dumps`, is skipped)

  const token = PG_TOKEN.test(seen) || reading.some((c) => {
    if (pgWord(namedProgram(c.argv[0])) || pgWord(namedProgram(typedWords(c)[0] ?? '')) || pgWord(c.argv[0]) || pgWord(typedWords(c)[0] ?? '') || globPg(c.argv[0], 0) || globPg(typedWords(c)[0] ?? '', 0)) return true;
    if (envPg(c)) return true;
    const runs = runsProgram(c); // once per command, not per word
    // (R1-B5: the typed words carry the same program text: aligned, they are the argv after `cut` prefix words (`PGAPPNAME=docs perl -pe …`); not aligned, they are read on their own)
    const typed = typedWords(c);
    const cut = typed.length - c.argv.length;
    const aligned = cut >= 0 && c.argv.every((w, k) => typed[cut + k] === w);
    const typedScript = (k) => (aligned ? k >= cut && isScriptText(c.argv, k - cut) : isScriptText(typed, k));
    return !pgDataOnly(c, true) && (runs || !dataOperands(c.argv)) && (c.argv.some((w, i) => laterPgOpt(w, !isScriptText(c.argv, i))) || typed.some((w, k) => laterPgOpt(w, !typedScript(k))));
  });
  const sdb = SDB_TEXT.test(seen);
  if (!token && !sdb) return null;
  const x = { cmds, scanRaw, io, depth: io.depth ?? 0 };
  if (token) {
    if (cmds.dqTrans === true) return 'the line holds a `$"…"` string the parser reads untranslated, next to a psql family word';
    if (feeds) return '`xargs` / `parallel` / `at` / `batch` / `crontab` builds a command from stdin and the line names a psql family program';
  }
  const infos = reading.map((c) => {
    const typed = typedWords(c);
    const cut = typed.length - c.argv.length;
    const aligned = cut >= 0 && c.argv.every((w, i) => typed[cut + i] === w);
    return { c, typed, cut, aligned, data: token && pgDataOnly(c, aligned && cut === 0) };
  });
  if (token) {
    // any NAME that can move a client (PGHOST …, DATABASE_URL, DOCKER_*) anywhere on a line with a family word, however it is set (`export PGHOST+=x`, `read PGHOST`, `${PGHOST:=x}`)
    // (scanRaw has the prose flags masked; a command's own words and env values stand in for its raw text, which would bring a PR body back; a line whose every command is data-only runs no client at all)
    const noClient = cmds.length === reading.length && infos.every((i) => i.data);
    const text = [String(scanRaw ?? ''), ...infos.filter((i) => !i.data).map((i) => [...wordsOf(i.c), ...Object.values(i.c.env ?? {})].join('\n'))].join('\n');
    if ((!noClient && PG_ENV_NAME.test(text)) || cmds.some((c) => Object.keys(c.env ?? {}).some((k) => PG_ENV_NAME.test(k)))) return 'the line names PG* / DATABASE_URL / DOCKER_* variables next to a psql family word';
  }
  for (const { c, typed, cut, aligned, data } of infos) {
    if (data) continue;
    const argv = c.argv;
    const own = wordsOf(c);
    if (token && envPg(c)) return 'an environment value names a psql family program';
    if (token && (nonLiteralHead(argv) || nonLiteralHead(typed))) return 'the command is run through a variable on a line that names a psql family program';
    const p = { aligned, cut, typed };
    const name = commandName(argv[0]);
    // a shell line an MCP tool runs may run on another host: this machine's Docker config, SQL file and localhost prove nothing there
    if (io.remote === true && (name === 'psql' || (name === 'docker' && own.some(pgWord)))) return 'the line is handed to an MCP tool that may run it on another host, where the local proofs of the two allowed psql shapes do not hold';
    if (name === 'psql') {
      const why = hostPsqlRefusal(c, x, p);
      if (why) return why;
      continue;
    }
    if (name === 'docker' && own.some(pgWord)) {
      const why = dockerPsqlRefusal(c, x, p);
      if (why) return `${why}; ${DOCKER_HINT}`;
      continue;
    }
    if (sdb && [...argv, ...typed].some((w) => commandName(w) === 'docker') && [...argv, ...typed].some((w) => F4_VERBS.has(w)) && [...argv, ...typed].some((w) => SDB_TEXT.test(w))) return `a docker line that runs, copies into or changes a \`supabase_db_*\` container (${DOCKER_HINT})`;
    if (token && name === 'sed' && sedRuns(argv)) return 'a `sed` whose script can run a program (the `e` command or the `e` flag of `s`) on a line that names a psql family program';
    if (!token || name === 'sed' || isPipelineBin(argv)) continue;
    const words = [...own, ...(aligned ? typed.slice(0, cut) : typed)];
    const runs = runsProgram(c);
    const dataOps = !runs && dataOperands(argv);
    for (const [i, w] of words.entries()) {
      if (i < own.length && isInlineProgram(own, i)) continue;
      if (PG_TOKEN.test(w) || PG_SET.has(commandName(w)) || (i === 0 && globPg(w, 0)) || (!dataOps && (pgWord(w) || laterPgOpt(w, !(i < own.length ? isScriptText(own, i) : !aligned && isScriptText(typed, i - own.length)))))) return `\`${w.slice(0, 40)}\` is a psql family program the guard does not know how to read here (a launcher, a quoted command string, or a client other than the two allowed psql shapes)`;
    }
  }
  return null;
}

// `scanRaw` is the line with the prose flags (commit message, PR body) masked; `wordsOf(cmd)` the words of one command without those prose values (a command inside `$(…)` or backticks in a prose value is its own command, so its words are still read)
// `reparse(text)` parses a quoted command string with the guard's own parser (same env and deadline as the outer parse, its own `bashState`); null = none given
// `io` ({ cwd, env, home, readBytes, platform, depth }): what the psql family reads from the world (the docker config, the SQL file); an absent seam refuses
export function findLiveDbCli(cmds, scanRaw, state, wordsOf = (c) => c.argv, reparse = null, io = {}) {
  const refuse = (why) => `live database: ${why}; ${OWNER_RUNS}.`;
  const reading = readingsOf(cmds, String(scanRaw ?? ''));
  const wordsOfCmd = wordsOf;
  wordsOf = (c) => { const o = cloneOf.get(c); return o ? [c.argv[0], ...wordsOfCmd(o).slice(1)] : wordsOfCmd(c); };
  const lineText = [scanRaw, ...cmds.map((c) => c.raw)].join('\n');
  const pg = pgFamilyRefusal(cmds, reading, scanRaw, lineText, wordsOf, io, reparse);
  if (pg) return refuse(pg);
  // R10-F1: xargs / parallel append words from stdin that no reading shows; with a supabase token on the line the call cannot be judged
  let lineHead; // sbTokenHead(lineText), computed at most once
  const lineHeadOnce = () => (lineHead ??= sbTokenHead(lineText));
  if (reading.some((c) => stdinFed(c) && buildsProgram(c, lineHeadOnce)) && SB_TOKEN.test(lineText)) return refuse('`xargs` / `parallel` builds a command from stdin and the line names supabase');
  for (const c of reading) {
    const typed = typedWords(c);
    // B1: each reading carries its own data flag. The argv (the parser unwrapped npx / timeout / env …) is judged by its own word 0. The words as typed: when they end with the argv, only the stripped PREFIX is judged here (`env`, `timeout 30`, by its own word 0, F2); when the parser rewrote words, the whole typed reading is, by its word 0
    const data = isDataWords(c.argv);
    const readings = [[c.argv, data]];
    const cut = typed.length - c.argv.length;
    if (cut >= 0 && c.argv.every((w, i) => typed[cut + i] === w)) { if (cut > 0) readings.push([typed.slice(0, cut), isDataWords(typed)]); } else readings.push([typed, isDataWords(typed)]);
    for (const [words, isData] of readings) {
      for (const call of supabaseCalls(words, isData)) {
        const why = supabaseRefusal(call.rest, state);
        if (why) return refuse(why);
      }
    }
    // (a clone stands for a command whose head is a loop variable: that command's own words too, so a rebinding the loop reading did not see still meets the variable-head check)
    const original = cloneOf.get(c);
    for (const words of [c.argv, typed, ...(original ? [original.argv, typedWords(original)] : [])]) {
      const why = variableHeadRefusal(words, state);
      if (why) return refuse(why);
    }
    // B10: a quoted word that holds a command line is read again (a data command, sed and the pipeline's own CLI take prose)
    if (data || commandName(c.argv[0]) === 'sed' || isPipelineBin(c.argv)) continue;
    const own = wordsOf(c);
    for (const [i, w] of own.entries()) {
      if (!sbTokenHead(w) || isInlineProgram(own, i)) continue;
      const why = reparse ? reparsedRefusal(commandText(w), state, reparse, 1) : NESTED_UNREAD;
      if (why) return refuse(why);
    }
  }
  // the Management API: every mention on the line (prose flags of a commit or PR already masked; a variable holding the URL is still caught) must name a dev project's own routes, by a clean path
  const texts = [String(scanRaw ?? ''), ...cmds.map((c) => [...wordsOf(c), ...Object.values(c.env ?? {})].join(' '))];
  // a line made only of commands that make no request (a search, an echo) may mention the hostname; a substitution or pipe into anything else is its own command and keeps the line checked
  if (reading.length && reading.every(makesNoRequest)) return null;
  for (const text of texts) for (const m of text.matchAll(/api\.supabase\.com/gi)) {
    const after = text.slice(m.index + m[0].length);
    const ref = /^\/v1\/projects\/([a-z0-9]{20})\//.exec(after)?.[1];
    if (!ref || !isDevRef(ref, state) || !cleanApiPath(after)) return refuse('the line names the Supabase Management API (api.supabase.com) for something other than a dev project\'s own routes');
  }
  return null;
}
