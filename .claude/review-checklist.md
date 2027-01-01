# Review checklist: what past reviews of this repository kept finding

Distilled from 243 accepted findings on 43 merged PRs. Check your change against it before you commit.

- **Identity:** compare permanent ids (a PR's node id, a full sha), never names, numbers or paths alone. The same number or name exists in another repository or on another server.
- **One target:** every read and write on one path uses the same repository, host and id as the check before it.
- **Missing is not equal:** a missing host, id, key or field (an old record) never passes a comparison. Two missing values are not a match.
- **Who decides:** a gate reads its rules from the trusted default-branch config, never from the working tree a PR can edit. Check who wrote a comment or review before it counts.
- **Moved in between:** the head, the base, a label or a remote can change between the check and the write. Pin the sha you checked and compare it again at the write.
- **Retry and two at once:** a retry, a lost reply or two terminals must not book, file or count twice, or erase the other one's work.
- **Old data:** state, comments and logs written by an older version still load. An older installation must not drop a mark that a gate needs (then, and only then, a new state version).
- **Redacted copies:** a restored or redacted record can hold stand-in text. Never show, compare or file a stand-in as if it were the real value.
- **Failed is not empty:** a read that failed, was cut off or timed out is not "nothing found". Say so, and keep the safe side.
- **Exit codes and recovery text:** each refusal says what to do next, and that command really works from that state, with `--repo` and the host kept.
- **Over-refusal:** a new check must still allow the everyday command, an ordinary file name with spaces, and the legacy record.
- **Shell text:** quotes, `$`, `(`, heredocs, redirects and pipes change what a command does. Use the shared parser, never a new regular expression.
- **Paths:** resolve links, `..`, case and renames (old and new path) before deciding that a file is outside a list.
- **Git output:** use `-z` or the helpers in `pipeline/lib/git.mjs`; file names, submodules, binary files and mode-only changes break hand-parsing.
- **Same kind twice:** a second finding of the same kind on one helper means the design is wrong. Remove the cause or the helper; do not patch the next shape.
- **Every caller:** grep for all readers and writers of a field, flag or output you change, the skill texts and `docs/cli.md` included.
- **Texts are code:** skill, agent and usage texts must name the real command, flag, output key and exit code.
- **Tests:** a test must fail without the fix. Use the real recorded shape, never write to the real log or home folder, and key fake files by `path.resolve`.
