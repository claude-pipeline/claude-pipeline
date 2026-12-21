# Old pipeline version folders move to a trash folder (#1565, redesign after PR #1584)

## In plain English
Since #1525 every pipeline update installs into its own folder under `~/.claude/pipeline-versions/`, and the old folders stay on disk (about 7 MB per update). PR #1584 tried to delete them automatically and was parked after 8 review rounds: every fix moved a "someone saves a file just before the delete" race. This change never deletes anything. Once an old folder has been out of use long enough, the update command moves the whole folder, in one rename, into `pipeline-versions/.trash/`. The owner empties that folder by hand whenever they like.

## Owner decisions
1. 2026-12-21 (click): start the redesign now, after PR #1584 was parked.
2. 2026-12-21 (#1565 comment, the redesign the owner chose): never delete in place; one rename of the whole folder into one trash folder; emptying the trash is a separate, explicit owner step.
3. Carried from #1541 (owner-approved windows): a retired folder goes after 1 hour when no live work is found, after 3 days whatever runs.

## Decisions settled in planning (not owner-only)
- **No delete code at all.** Nothing in this change removes a file or folder; emptying the trash is by hand (Finder, or `rm -rf` in the owner's own terminal). An owner-run "empty trash" command is not part of this PR (it would bring back delete-path review for little gain).
- **No manifest / identity checks before the move.** #1584's checks guarded against deleting owner files. A rename inside the same `pipeline-versions/` folder keeps every byte, owner edits included, so those checks protect nothing here. The only checks left are the ones that stop a move from breaking the install: never the current version, never through a link.
- **Runs from `pipeline update` only (manual and `--scheduled`), not from the installer.** The move happens after the installer child has exited, under the installer's own per-home write lock (`installLockName` / `installLockDir`, taken with `tryAcquire`; a held lock = skip this run, nothing moved, no warning). The installer is not changed except uninstall's wording, so no live-work scan runs under the machine-wide admission lock (keeps #1591 from getting worse).
- **The clock** is the time the CURRENT version was installed (its folder name `<sha12|local>-<YYYYMMDDTHHMMSSZ>[-n]`, written by the installer): every other folder was retired at or before that moment. A current name without a readable stamp, or a stamp in the future, moves nothing. Never a folder's mtime.
- **Live-work scan** (`scanLiveWork`, 30 s deadline) only when a candidate is between 1 hour and 3 days old; scanned BEFORE taking the lock (a new process always starts from the current version through the link, never from a retired folder, so a "nothing runs" answer stays true). A scan that throws or overruns = live (only the 3-day rule applies).

## Design

### A. `moveRetiredVersions(home, { now, scan, lock })` — new, in `pipeline/lib/installer.mjs` (versioned-layout section)
Returns `{ moved: [name], kept: [{ name, reason }], warnings: [string], trash }`; never throws (an unexpected error becomes one warning).
1. `pipelineLayout(home)` must be `'ours'`; any other kind ⇒ nothing moved (no warning for `missing`/`dir`; one warning for `foreign`).
2. Candidates: entries of `versionsRoot(home)` whose name matches `FOLDER_NAME` (so `.trash`, `.DS_Store` are never candidates), `lstat` a real directory (a link or junction is skipped, kept with a warning), and not the current version (`isCurrentVersionDir`).
3. Age from the clock above: under 1 h ⇒ kept (`too-new`); 1 h–3 days ⇒ moved only if `scan()` returns an empty list (one scan per run, only when such a candidate exists), else kept (`live-work`); 3 days or more ⇒ moved.
4. Take the install write lock (`lock()` seam; default `tryAcquire(installLockName(home), { dir: env.PIPELINE_LOCK_DIR || installLockDir(home) })`). Not acquired ⇒ return, nothing moved. Release in `finally`.
5. Under the lock, per candidate, right before its rename: re-read `pipelineLayout(home)` (must still be `'ours'`), re-check the candidate is not the current version and is still a real directory (lstat). Any failure ⇒ that folder is kept, no warning.
6. Trash: `versionsRoot(home)/.trash`, created with `mkdirSync` (not recursive) when missing; it must `lstat` as a real directory, else nothing is moved and one warning is given. Destination `.trash/<name>.<random>` (`<random>` = 16 hex characters from `crypto.randomBytes(8)`), a path that does not exist yet and is not created beforehand (lstat; another draw, at most 5 tries, else kept with a warning), so the rename can replace nothing. `renameWithRetry(src, dest)` (Windows retries for a briefly held file). A rename error (EPERM/EBUSY on Windows when a process still holds the folder, EXDEV, anything) ⇒ that folder is kept with one warning; the rest go on.
7. After the moves: if `pipelineLayout(home)` is no longer `'ours'` or the link's real path is inside `.trash`, one warning naming it (this cannot happen with the checks above; the line makes a regression visible instead of silent).

### B. `pipeline update` (pipeline/commands/update.mjs, pipeline/lib/auto-update.mjs)
- Manual `pipeline update`: after the install step (whether it installed or found nothing to do), call `moveRetiredVersions`; print `moved N old pipeline version folder(s) to <trash>; delete that folder by hand whenever you like` when N > 0, and each warning. Never changes the exit code.
- `--scheduled`: the same call on every run, whatever else the run decides, only for the account's own claude-home (the scheduled installer already refuses any other home; reuse that check). Moves and warnings ride in the `--json` result (`trashedVersions`, `trashWarnings`, at most 10 warnings plus `(+N more)`), so the job log shows them; a run that would be silent is not silent when something was moved or warned.
- The pipeline is unchanged for a home that does not use the versioned layout.

### C. Uninstall wording (install.mjs, via Edit only)
Uninstall still removes only our link and the current version folder. The "left pipeline-versions/ in place" warning says it holds old versions and `.trash/`, to be deleted by hand. Comments that say "nothing removes them (#1565)" (install.mjs, installer.mjs, auto-update.mjs, live-work-scan.mjs, seams.mjs) are updated to say old folders move to `.trash/` after the windows above.

### D. Running process in a moved folder
A process still running from a retired folder keeps the modules it already loaded; a module it loads later from the old path fails. That is why the windows exist (unchanged from #1541). `isInstalledCopy` stays true for a moved folder (its `INSTALLED.json` moves with it), so such a process never honours test seams.

## Tests (rule 6: each names the failure it catches; extend test/install.test.mjs and test/update-scheduled.test.mjs)
1. A retired folder past 3 days is moved to `.trash/<name>.<random>` byte for byte (an owner-added file inside it included); the current folder and the link are untouched. Catches: anything deleted, or the current version moved.
2. A retired folder under 1 hour stays; one between 1 hour and 3 days stays when the scan reports live work or throws, and moves when the scan is empty. Catches: a running review losing its files.
3. Another install holding the write lock ⇒ nothing moved. Catches: a move racing a link switch.
4. A link (symlink; junction on Windows) at a folder name in `pipeline-versions/`, and a link at `.trash` ⇒ nothing moved through it, warning given. Catches: moving the owner's content elsewhere.
5. A name already taken in `.trash` ⇒ moved to `<name>.1`, the old one untouched. Catches: a rename replacing an earlier trashed folder.
6. A rename that fails (seam) ⇒ that folder kept with a warning, the run's exit code unchanged. Catches: a failed move failing the update.
7. Scheduled run: moves and warnings reach the `--json` result. Catches: silent job.
8. Uninstall leaves `.trash/` and its contents in place.

## Out of scope
- An "empty trash" command; trash size in `pipeline doctor` or the SessionStart notice (file as an idea if wanted).
- PR #1584 and the follow-ups it filed about its own remover (#1590, #1608, #1622, #1623, #1630, #1631): they describe code that exists only on that branch. Closing them is the owner's call once this merges.

## Risk
Medium: unattended code in the installed pipeline, but it only renames inside `pipeline-versions/`, under the install lock, and never the current version. Size: ~120 source lines + tests, one PR.
