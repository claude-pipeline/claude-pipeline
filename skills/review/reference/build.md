# Build details (section 1, steps 2-5)

The full text of steps 2-5 of "1. Branch and build"; SKILL.md keeps one line per step.

Step 1 (the worktree): `worktreeDir` from `P config` is absolute (the main worktree's `worktree_dir`); a relative path resolved from inside a worktree nests the new one inside it, where cleanup cannot see it.

Before step 2, when the issue numbers are known: `P issues claim --issue N[,M]`. It marks them `in-progress` at once, so another terminal does not build them too. Exit 1 `already-claimed` and neither you nor the owner added the label ⇒ another session is building it: stop and tell the owner. Exit 1 `not-open` ⇒ check the numbers. The later `claim --pr` (step 4) takes the claim over. A build given up before a PR exists ⇒ only the session that claimed it, and only while its claim is under 24 h old, removes the label by hand (`gh issue edit N --remove-label in-progress`); later leave it to the sweep (it frees a claim after 24 h, and another session may hold the issue by then).

2. ONE `implementer` dispatch builds the whole change (task list in order, commits in small steps): hand it the tasks, worktree path, acceptance criteria, the tests to write
   (the implementer's test rules apply: each test names the production failure it catches, no test without one, extend an existing file first; a bug ⇒ the failing test first, its failing output kept; database / permission change ⇒ allow and deny tests), `verify.quick`, and the commit trailer your system context prescribes (pass it verbatim). Tell it: return immediately when done; no background work; quick verify runs as a `job start` job (never a background Bash); waits only via `job wait` (max 3), else `Status: waiting-on-job <name> <runId>`; it hands back once. More dispatches only when the
   change is big: > ~500 changed non-test lines expected, more than one subsystem, or parts on disjoint files worth running in parallel (only on different files). An implementer that
   stops before it is done (call budget, context) ⇒ continue THE SAME agent once (SendMessage with what is left; extend its budget once) before a fresh dispatch, which gets only the rest.
   A LATER fix round never continues an implementer already past ~60 tool calls: dispatch a fresh one with only the round's accepted-items path and the worktree (it also skips re-reading the old transcript).
   After ANY implementer leg: no summary / diff stat in its result AND `git rev-parse HEAD` unchanged ⇒ the leg is `stalled`, not done: extend once (`touch ~/.claude/state/subagent-budget/extend-<agentId>`) and resume it, or dispatch a fresh one; never push, mark-implemented or start the next round on an empty leg (#621).
   An implementer that ends with no report ⇒ first `P job read verify-quick` in its worktree: a job still running ⇒ take its runId and `job wait` for it; then read its commits (`git log`) and the repo's `verify.report` (default `.verify/report.json`: its `git.head` and finish time vs the last commit) before continuing it or dispatching a fresh one.
3. Quick check on the changed area (`verify.quick`) after each dispatch and before every push. Red ⇒ implementer with the failing
   step and excerpt, max 3 fix cycles; still red ⇒ stop (outcome `blocked`): before the PR exists (step 4) only report to the owner; once it exists,
   first `gh pr edit N --add-label pipeline-blocked` and `P comment --pr N --kind blocked`, then the stop ritual.
4. Draft PR: `git push -u origin agent/<slug>`, `gh pr create --draft --title "<title>" --body-file <file>`. The body opens
   with `## In plain English` (2–4 jargon-free sentences: what changes for users and why), then what and why, tests added, the quick check
   and its head sha, risk. Issues it closes: one keyword per issue, `Closes #170. Closes #171.` (GitHub closes only the first number of
   `Closes #170, #171`). Right after the PR exists, `P issues claim --pr N` adds `in-progress` to those issues (same repository only; a GitHub error is a warning, never a stop). Only a mark: a merge closes the issue, a parked (still open) PR keeps it, and a PR closed unmerged loses it within ~6 h (the queue-sweep runs `P issues sweep`; run it yourself to clear it now), and when work resumes on such a PR (an extra round, a restart) rerun `P issues claim --pr N` (safe to repeat; if the closed PR's mark is still on the issue it adds no new label event, so run `P issues sweep` first, or remove and re-add the label by hand). UI change ⇒ `P artifacts push --pr N --dir .verify/screenshots`, put the returned image links in the body.
5. `mkdir -p .review`, then on the real diff: `P risk --base origin/<default_branch> --head HEAD`,
   `P hardstops --base origin/<default_branch> --head HEAD > .review/hardstops.json` (kept: 3.3 names its hits) and `P integrity --base origin/<default_branch> --head HEAD`.
   Note whether ANY item is `blocking` or `ownerMerge` (hard-stop) or a test-integrity `violations` / `ownerMerge` entry; 3.3 depends on it. The review below runs either way.
   `owner_approval: label`: a blocking hit or a violation you cannot undo ends in a park (below) after the review. `owner_approval: chat`: nothing blocks, the hits are
   advisory + `ownerMerge`, and the PR ends with the owner-merge ending of 3.3 (no `needs-human` label).
