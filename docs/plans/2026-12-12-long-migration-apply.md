# One-click approval for long database changes, and a pipeline-run apply step (#1190)

## In plain English
A database change longer than 300 lines cannot be approved with one click today, and even a short one has to be retyped by Claude into the apply tool (big files fail to copy exactly; the Supabase confirmation pop-up can expire unseen in a sub-agent). After this change a long file gets a short approval block (what kinds of statements, which are destructive, size, a link to the exact file), and a new pipeline command runs the exact committed file itself once the owner has clicked (or, with auto-apply on, once the owner said "merge"). Claude never retypes SQL.

## Owner decisions (2026-12-12, one dialog)
1. **Long block = summary + link.** A migration over 300 lines is shown as statement kinds (with the destructive flags), line and byte count, Claude's summary and a GitHub link to the file at the bound head; still bound to the file's sha256. Short files keep the full SQL block.
2. **Both paths.** The new apply step serves the click/typed go AND post-merge auto-apply (issue item 4 folded in).
3. **Every migration.** The review skill uses the new step for every migration file, short or long; `apply_migration` stays valid as a fallback.
Also in force: 2026-12-12 "Build it now, break the freeze" (the claude-pipeline freeze is lifted for #1190 only).

## Design

### A. The block (pipeline/hooks/lib/live-db-go.mjs)
- `MIGRATION_MAX_LINES` (300) becomes the full-display threshold, no longer a refusal. New `MIGRATION_MAX_BYTES = 1 MiB`: a bigger file is refused (bounds hook work).
- `migrationSqlProblem`: char rules (`sqlCharProblem`), the size cap, and the three-backtick rule ONLY for a file shown in full (the summary layout shows no SQL, so a backtick line cannot close a fence there).
- `buildBlock` for a migration over 300 display lines: the fence and SQL lines are replaced by ONE line
  `SQL not shown (<N> lines, <B> bytes; over 300 lines): https://github.com/<repo>/blob/<head40>/<file>`.
  The layout is chosen by the file alone, so the rebuild is deterministic. A long file with no origin repo is refused (the owner could not open it).
- `verifyBlock` reads both layouts (the summary one is 7 lines: header, Migration, Statements, SQL-not-shown, summary, binding, closing). The rebuild picks the layout from the file at the bound head, so a short file dressed as a summary block (hiding its SQL) or a long one dressed as a full block fails the line-by-line compare. `leading` / `blockLines` stay correct for both.
- `present` output adds `layout: 'full' | 'summary'`; its usage text drops "at most 300 lines".
- The click dialog (`liveDbAsk`): for a summary block the Yes option says it applies exactly the file linked above (the full layout keeps today's text, so asks already issued still verify). The layout is read from the block text, so `installedParts` rebuilds the same dialog.

### B. `pipeline live-db apply` (pipeline/commands/live-db.mjs)
`pipeline live-db apply --project <ref> --file supabase/migrations/<f>.sql [--commit <40-hex>]`, run inside the repository (default commit: HEAD).
Every check that can refuse runs BEFORE the go is claimed, so a refusal never spends a go:
1. args; session = `CLAUDE_CODE_SESSION_ID` (SESSION_RE), missing ⇒ refused (run it from the Claude Code session that holds the go);
2. registry readable, the ref live (`liveLabel`), a numbered file refused (`numbered-migration`);
3. bytes = the git object `<commit>:<file>` (never the working tree); `sqlCharProblem`, the 1 MiB cap;
4. the `supabase` binary found (PATH, then the usual install dirs; Windows via the existing resolver); none ⇒ exit 3, nothing claimed;
5. the wrapped file written to a private temp dir: `BEGIN;\n` + bytes (+ `\n` when the file has no final newline) + `COMMIT;\n`.
Then the claim, through ONE function shared with the guard (factored out of `decide()` in live-db-guard.mjs so the MCP path behaves exactly as before): the owner's go first (`claimLiveDbGo`), else auto-apply (`autoApply`) when the project has it on.
- Session binding for the CLI: only records of this session whose own `transcript_path` is the session's main transcript (basename `<session>.jsonl`, no `subagents` segment) count; provenance is re-checked from that transcript exactly as the hook does. The hook's call keeps its strict "same transcript as this call" rule (an explicit option, never an optional argument a hook caller could drop).
- Auto path: `autoApply` with a `carrier: 'cli'` flag that skips only the trusted-MCP-server re-check (there is no MCP server; the target is the explicit `--remote=<ref>`). Every other auto check (merged PR added these exact bytes, 7 days, after-deploy proof, registry lock, attempt history) is unchanged.
- Claimed ⇒ run `<supabase> db query --remote=<ref> --yes -f <wrapped>` with cwd = the temp dir (no repo config or .env is read), a 15-minute timeout, bounded output. Report `{ok, applied, attempted, via, name, ref, label, sqlSha256, commit, exitCode, timedOut, stderrTail}`; a failed or timed-out run says the go is used and the live state must be checked read-only first. The temp dir is removed.
- The migration ledger is not stamped (the same as today's owner-run recipe; `apply_migration` stamps its own timestamp, which EagleWatch already ignores: the effect check is the proof).

### C. Guard text
The `apply_migration` deny names the new step after the go. `supabase db query --remote` stays refused for Claude (unchanged).

### D. Docs
`live-db.mjs` usage, docs/cli.md "Live database guard" (summary layout, apply step, session binding, residuals below), skills/review/reference/owner-merge.md (Live-database go steps and auto-apply step 5 use `P live-db apply`; `apply_migration` as fallback).

Residuals (documented): the session id comes from the environment (the agent's word); a spoofed id can only use a go for exactly the approved bytes, project and name, once, the same reach as `merge --owner-go`'s any-session read. A long block shows no SQL lines: the owner relies on the statement kinds, the destructive flags, the reviewed PR and the link.

## Tests (each names the failure it catches)
- live-db-go: a 301+-line file builds and verifies a summary block (long files refused / summary unverifiable); a short file shown as a summary block is refused (SQL hidden for a short file); a summary block whose sha is not the file at its head is refused (changed byte after the go); a file over 1 MiB is refused.
- live-db-click: a click on a summary-layout dialog records the go (long-file clicks not counting).
- live-db-apply (new): allow: a go of this session runs supabase once with `db query --remote=<ref> --yes -f` and a file holding BEGIN + the exact bytes + COMMIT; deny (supabase never run): changed byte after the go, second use, another project, a go from another session, no session id, numbered file, dev ref; supabase missing ⇒ exit 3 and the go still unused; auto path: auto-apply on + merged-PR stub runs with no go, a second run is refused.

## Scope / split
One PR (rule 5): ~300 non-test lines in one subsystem (the live-database guard). No split reason applies.
