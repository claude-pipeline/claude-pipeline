// The review-complete marker (Phase 3a): only `pipeline review-complete` may post it, so every gh route an agent can see that
// would put it in a PR or issue text is refused, including text built at run time and body files written on the same line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateGitCommand, RUN_MARKER_TEXTS, STATE_MARKER_TEXT, TRIAGE_MARKER_TEXT } from '../pipeline/hooks/lib/git-policy.mjs';
import { MARKERS } from '../pipeline/lib/render.mjs';
import { encodeRecord, STATUS_START, STATUS_END } from '../pipeline/lib/run-record.mjs';
import { renderEvent } from '../pipeline/lib/run-events.mjs';
import { followupMarker } from '../pipeline/commands/followups.mjs';
import { encodeForComment } from '../pipeline/lib/state.mjs';

const dir = mkdtempSync(join(tmpdir(), 'marker-'));
const MARKER = '<!-- claude-pipeline:review-complete v1 -->';
writeFileSync(join(dir, 'marked.md'), `${MARKER}\nreviewed\n`);
writeFileSync(join(dir, 'plain.md'), 'a normal comment\n');
const decide = (command) => evaluateGitCommand(command, { cwd: dir }).decision;

test('the marker is refused in comment text, body files and gh api writes', () => {
  for (const command of [
    `gh pr comment 5 --body '${MARKER}'`,
    `gh pr comment 5 -b 'x <!-- CLAUDE-PIPELINE:REVIEW-COMPLETE v2 -->'`,
    `gh issue comment 5 --body='claude-pipeline:review-complete'`,
    'gh pr comment 5 --body-file marked.md',
    'gh pr comment 5 -F marked.md',
    'gh pr review 5 --comment -F marked.md',
    'gh pr edit 5 --body-file=marked.md',
    `gh api repos/acme/app/issues/5/comments -f body='${MARKER}'`,
    'gh api repos/acme/app/issues/5/comments -F body=@marked.md',
    'gh api -X PATCH repos/acme/app/issues/comments/9 --input marked.md',
    `gh pr comment 5 --body-file - <<< '${MARKER}'`,
  ]) assert.equal(decide(command), 'deny', command);
});

test('security review: text built at run time or a body file written on the same line is refused', () => {
  for (const command of [
    'gh pr comment 5 --body "$(cat marked.md)"',
    'gh pr comment 5 --body "`cat marked.md`"',
    'gh pr comment 5 -b "$BODY"',
    'gh pr comment 5 --body-file "$F"',
    "printf 'claude-pipeline:review-complete' > new.md && gh pr comment 5 -F new.md",
    'cp marked.md new.md && gh pr comment 5 --body-file new.md',
  ]) assert.equal(decide(command), 'deny', command);
});

test('security review 2: pflag spellings, grouped shorts, unreadable body files and the editor routes', () => {
  for (const command of [
    'gh pr comment 5 -F=marked.md',
    'gh pr comment 5 -wF marked.md',
    'gh pr comment 5 -wFmarked.md',
    'gh pr comment 5 -wF=marked.md',
    'gh pr comment 5 --body-file missing.md',
    'gh pr comment 5 -F .',
    'gh pr comment 5 --editor',
    'gh pr comment 5 -e',
    'gh pr create -T bug.md',
    'gh pr create --template bug.md',
    'gh pr create --recover draft.json',
    'gh issue comment 5 -we',
  ]) assert.equal(decide(command), 'deny', command);
  for (const command of ['gh pr comment 5 -F=plain.md', 'gh pr comment 5 -wF plain.md', 'gh pr comment 5 --body-file=plain.md']) {
    assert.equal(decide(command), 'allow', command);
  }
});

test('security review 3: short flags read with each verb\'s gh table (unknown ones refused); shell-expanded body-file names refused', () => {
  for (const command of [
    'gh pr comment 5 -cFmarked.md', // -c is no flag of pr comment: not read as text that would hide -F
    'gh pr comment 5 -xF marked.md',
    'gh issue comment 5 -zb hi',
    'gh pr comment 5 -F ~/marked.md',
    'gh pr comment 5 -F mark*.md',
    'gh pr comment 5 --body-file "mark?d.md"',
    'gh pr comment 5 --body-file m[a]rked.md',
    'gh pr comment 5 --body-file {marked,plain}.md',
  ]) assert.equal(decide(command), 'deny', command);
  for (const command of [
    'gh pr merge 5 --squash --auto -d -t "subject" --match-head-commit ' + 'a'.repeat(40),
    'gh pr review 5 -c -b "fine"',
    'gh pr review 5 -cF plain.md',
    'gh pr create -d -B main -t title -F plain.md',
    'gh pr comment 5 -R acme/app -F plain.md',
    'gh pr comment 5 -RFoo/bar -F plain.md',
    'gh pr close 5 -d -c "done"',
  ]) assert.equal(decide(command), 'allow', command);
});

test('Codex review of 4c595df: gh api writes with escaped markers, run-time fields, stdin or same-line input files are refused', () => {
  writeFileSync(join(dir, 'escaped.json'), '{"body":"<!-- claude-pipeline\\u003areview-complete v1 -->\\nx"}');
  writeFileSync(join(dir, 'nested.json'), '{"query":"mutation($b:String!){addComment(input:{subjectId:\\"X\\",body:$b}){clientMutationId}}","variables":{"b":"claude-pipeline\\u003Areview-complete"}}');
  writeFileSync(join(dir, 'plain.json'), '{"body":"a normal comment, $5 well spent"}');
  for (const command of [
    'gh api repos/acme/app/issues/5/comments --input escaped.json',
    'gh api graphql --input nested.json',
    "gh api graphql -f query='mutation { addComment(input: {subjectId: \"X\", body: \"claude-pipeline\\u003areview-complete\"}) { clientMutationId } }'",
    'gh api repos/acme/app/issues/5/comments -f body="$(cat marked.md)"',
    'gh api repos/acme/app/issues/5/comments -f body="$BODY"',
    'gh api repos/acme/app/issues/5/comments -F body=@"$F"',
    'gh api repos/acme/app/issues/5/comments --input -',
    'gh api repos/acme/app/issues/5/comments --input missing.json',
    'gh api -X PATCH repos/acme/app/issues/comments/9 -F body=@missing.md',
    'gh api graphql -f query=\'mutation($b: String!) { addComment(input: {subjectId: "X", body: $b}) { clientMutationId } }\' -f b="$BODY"',
    "printf 'claude-pipeline\\072review-complete' > made.md && gh api repos/acme/app/issues/5/comments -F body=@made.md",
    "printf 'claude-pipeline\\072review-complete' > plain.md && gh api repos/acme/app/issues/5/comments -F body=@plain.md", // (exists, rewritten)
    'cp escaped.json plain.json && gh api repos/acme/app/issues/5/comments --input plain.json',
    'gh api repos/acme/app/issues/5/comments -F body=@mark*.md',
  ]) assert.equal(decide(command), 'deny', command);
  for (const command of [
    'gh api repos/acme/app/issues/5/comments --input plain.json',
    'gh api repos/acme/app/issues/5/comments -F body=@plain.md',
    "gh api repos/acme/app/issues/5/comments -f body='looks good'",
    'gh api repos/acme/app/pulls/5/comments',
    'gh api graphql -f query=\'query { viewer { login } }\' -f owner="$OWNER"',
  ]) assert.equal(decide(command), 'allow', command);
});

test('Codex recheck + security review of ee9899f: double-quoted GraphQL, replaced GraphQL input, run-time endpoint, \\u{..} escapes', () => {
  writeFileSync(join(dir, 'request.json'), '{"query":"query { viewer { login } }"}');
  writeFileSync(join(dir, 'forged.json'), '{"query":"mutation { addComment(input: {subjectId: \\"X\\", body: \\"hi\\"}) { clientMutationId } }"}');
  // (#663: an input file the line replaces is judged on the text it will hold: a copy holding the marker is refused, a clean copy passes like the file itself)
  writeFileSync(join(dir, 'forged-marker.json'), `{"query":"mutation { addComment(input: {subjectId: \\"X\\", body: \\"${MARKER}\\"}) { clientMutationId } }"}`);
  for (const command of [
    'gh api graphql -f query="mutation { addComment(input:{subjectId:\\"X\\",body:\\"$BODY\\"}) { clientMutationId } }"',
    'gh api graphql -f query="mutation($b: String!) { addComment(input:{subjectId:\\"X\\",body:$b}) { clientMutationId } }" -f b=hi',
    'gh api graphql -f query="mutation { minimizeComment(input:{subjectId:\\"$X\\",classifier:SPAM}) { clientMutationId } }"',
    'gh api graphql -f query="$Q"',
    "echo 'query { viewer { login } } $X' && gh api graphql -f query=\"query { viewer { login } } $X\"",
    // (security review of de35615: empty quotes around an unquoted, expanded word; a literal decoy word with the same text)
    "gh api graphql -f ''query=query{viewer{login}}$X''",
    "gh api graphql -f 'query=query{viewer{login}}$X' -f query=query{viewer{login}}$X",
    "gh api graphql -f query='query { viewer { login } }'\"$X\"",
    // (security review of 27f228c: a spelling outside an exact list (-f=V) next to a literal decoy; a word the guard expanded)
    "gh api graphql -f=query=query{viewer{login}}$X --raw-field='query=query{viewer{login}}$X'",
    "Y=1; gh api graphql -f query='query($o: String!) { repository(owner:$o, name:\"x\") { id } }' -f o=$Y",
    'cp forged-marker.json request.json && gh api graphql --input request.json',
    'gh api "$EP" -f body="$B"',
    'gh api "$EP" --input -',
    "gh api graphql -f query='mutation { addComment(input: {subjectId: \"X\", body: \"claude-pipeline\\u{3a}review-complete\"}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { addComment(input: {subjectId: \"X\", body: \"claude-pipeline\\u{00003A}review-complete\"}) { clientMutationId } }'",
  ]) assert.equal(decide(command), 'deny', command);
  for (const command of [
    "gh api graphql -f query='mutation($id: ID!) { markPullRequestReadyForReview(input:{pullRequestId:$id}) { clientMutationId } }' -f id=X",
    "gh api graphql -f query='query($o: String!) { repository(owner:$o, name:\"x\") { id } }' -f o=\"$OWNER\"",
    "gh api graphql -f 'query=query($o: String!) { repository(owner:$o, name:\"x\") { id } }' -f o=acme",
    'gh api graphql --input request.json',
    'gh api "$EP" -F body=@plain.md',
    'cp forged.json request.json && gh api graphql --input request.json',
  ]) assert.equal(decide(command), 'allow', command);
});

test('ordinary comments, reads and the review-complete command itself still pass; so does P merge --owner-go', () => {
  for (const command of [
    'gh pr comment 5 --body "looks good"',
    'gh pr comment 5 --body-file plain.md',
    'gh pr view 5 --comments',
    'grep -rn "claude-pipeline:review-complete" pipeline',
    'node /opt/pipeline/bin/pipeline.mjs review-complete --pr 5',
    'node /opt/pipeline/bin/pipeline.mjs merge --pr 5 --owner-go',
  ]) assert.equal(decide(command), 'allow', command);
});

// Phase 3b: `pipeline state show --pr N` rebuilds .review/state.json from the newest triage comment of the viewer (the agent's own
// login), so the triage and state markers may only come from `pipeline comment --kind triage`, like the review-complete marker.
test('Phase 3b: the triage and review-state markers are refused like the review-complete marker', () => {
  const state = encodeForComment({ version: 1, pr: 5, rounds: [] });
  writeFileSync(join(dir, 'triage.md'), `${MARKERS.triage}\n${state}\n`);
  for (const command of [
    `gh pr comment 5 --body '${MARKERS.triage}'`,
    `gh pr comment 5 --body '${state}'`,
    'gh pr comment 5 -b "x <!-- CLAUDE-PIPELINE:TRIAGE -->"',
    'gh pr comment 5 --body-file triage.md',
    'gh pr review 5 --comment -F triage.md',
    `gh api repos/acme/app/issues/5/comments -f body='${MARKERS.triage}'`,
    'gh api -X PATCH repos/acme/app/issues/comments/9 --input triage.md',
    "gh api repos/acme/app/issues/5/comments -f body='claude-pipeline\\u003astate:x'",
    "printf 'claude-pipeline:triage' > new2.md && gh pr comment 5 -F new2.md",
  ]) assert.equal(decide(command), 'deny', command);
  for (const command of [
    'gh pr view 5 --comments',
    'node /opt/pipeline/bin/pipeline.mjs comment --pr 5 --kind triage',
    'node /opt/pipeline/bin/pipeline.mjs state show --pr 5',
  ]) assert.equal(decide(command), 'allow', command);
});

test('Phase 3b: the guarded marker texts are the ones the pipeline writes', () => {
  assert.ok(MARKERS.triage.includes(TRIAGE_MARKER_TEXT));
  assert.ok(encodeForComment({ pr: 1 }).includes(STATE_MARKER_TEXT));
});

// Phase 3b: every marker the pipeline's commands write is refused in hand-posted text: each one as the real writer renders it.
test('Phase 3b: the run markers (summary, record, status, needs-human, blocked, awaiting-review, events, follow-ups) are refused too', () => {
  const written = [...Object.values(MARKERS), encodeRecord({ v: 1, step: 'merge' }), STATUS_START, STATUS_END,
    renderEvent('rollback-result', 'r1', 'rolled back', { ok: true }), followupMarker(7, { fingerprint: 'fp1', id: 'R1-S1' })];
  for (const text of written) {
    assert.ok(RUN_MARKER_TEXTS.some((m) => text.toLowerCase().includes(m)) || text.includes(TRIAGE_MARKER_TEXT), `not guarded: ${text.slice(0, 60)}`);
    const body = JSON.stringify(`${text}\nhand-written`);
    assert.equal(decide(`gh pr comment 7 --body ${body}`), 'deny', text.slice(0, 60));
    assert.equal(decide(`gh issue create --title t --body ${body}`), 'deny', text.slice(0, 60));
  }
  // the words alone, in prose, are not a marker
  assert.equal(decide('gh pr comment 7 --body "the summary comment is updated by the pipeline"'), 'allow');
});

// Fable attacker pass (Phase 3b): the run record lives in a comment of the agent's own login, and P merge reads a missing record as an
// ordinary run, so deleting or blanking a comment by hand is refused (no marker needed); the pipeline commands update their own.
test('Phase 3b: editing or deleting an existing comment by hand is refused', () => {
  for (const cmd of ['gh api -X DELETE repos/acme/app/issues/comments/9', 'gh api -X PATCH repos/acme/app/issues/comments/9 -f body=x',
    'gh api --method=delete /repos/acme/app/pulls/comments/9', 'gh api -X PUT repos/{owner}/{repo}/issues/comments/9 -f body=x',
    'gh pr comment 7 --edit-last --body x', 'gh pr comment 7 --delete-last --yes', 'gh api -X POST -X DELETE repos/acme/app/issues/comments/9',
    'gh api repos/acme/app/issues/comments/9 -f body=x', 'gh api -X POST repos/acme/app/issues/comments/9',
    `gh api -X POST -X DELETE repos/acme/app/issues/7/labels/${'needs'}-human`, // (gh takes the last -X: a guard label deleted) 'gh issue comment 7 --edit-last=true -b x',
    'gh api graphql -f query=\'mutation { updateIssueComment(input: {id: "IC_1", body: "x"}) { clientMutationId } }\'',
    'gh api graphql -f query=\'mutation { deleteIssueComment(input: {id: "IC_1"}) { clientMutationId } }\'']) {
    assert.equal(decide(cmd), 'deny', cmd);
  }
  for (const cmd of ['gh pr comment 7 --body x', 'gh api repos/acme/app/issues/comments/9', 'gh api -X POST repos/acme/app/issues/comments/9/reactions -f content=+1',
    'gh api repos/acme/app/issues/7/comments -f body=x']) {
    assert.equal(decide(cmd), 'allow', cmd);
  }
});

// #663: a body file the line writes itself (a quoted heredoc, `cat > F <<'EOF'`) before the gh command that posts it. The text is known
// from the line, so it is judged; the old refusal ("may be written earlier on this line") stopped the plain, safe way to write a body.
// (a relative name, judged against the test's cwd `dir` on every platform: a POSIX absolute path such as /tmp/x is not provably one file for
// Git Bash and for path.resolve on Windows, so the guard rightly refuses it there)
const BF = 'ew-663-body.md';
const heredoc = (text, q = "'") => `cat > ${BF} <<${q}EOF${q}\n${text}\nEOF\n`;
const GH_SITES = [
  (f) => `gh issue create -R o/r --title t --body-file ${f}`,
  (f) => `gh pr comment 5 --body-file ${f}`,
  (f) => `gh pr create -R o/r --title t -F ${f}`,
  (f) => `gh api repos/o/r/issues/5/comments --input ${f}`,
  (f) => `gh api repos/o/r/issues/5/comments -F body=@${f}`,
];

test('#663: a body file written by a quoted heredoc earlier on the line is allowed when its text is clean', () => {
  // catches: the guard refusing every `cat > F <<'EOF' ... EOF` then `gh ... --body-file F`, so agents cannot post a multi-line body
  for (const site of GH_SITES) assert.equal(decide(heredoc('some text\nmore text') + site(BF)), 'allow', site(BF));
  // (also when the file is written by printf, and chained with &&)
  assert.equal(decide(`printf 'plain body' > ${BF} && gh pr comment 5 --body-file ${BF}`), 'allow');
});

test('#1335: a body file written by an unquoted heredoc with nothing to expand is read as written', () => {
  // catches: refusing `cat > F <<EOF ... EOF` then `gh ... --body-file F` only because the delimiter is not quoted, though a body without
  // `$`, a backtick or a backslash reaches the file exactly as typed (so the agent had to rewrite an ordinary body with a quoted delimiter)
  for (const site of GH_SITES) assert.equal(decide(heredoc('some text\nmore text - a (list), 50% done', '') + site(BF)), 'allow', site(BF));
  // (and it is READ, not waved through: a refused pipeline marker in the plain unquoted body still refuses)
  for (const body of [MARKER, '<!-- claude-pipeline:triage v1 -->', `intro\n${MARKER}\nend`]) {
    for (const site of GH_SITES) assert.equal(decide(heredoc(body, '') + site(BF)), 'deny', `${body} | ${site(BF)}`);
  }
});

test('#1335: a marker split between a printf prefix and a plain unquoted heredoc append is found only by reading the reconstructed file', () => {
  // catches: the unquoted-heredoc append being skipped when the body file is rebuilt (the whole marker is on no line of the command, so only the
  // reconstructed file text holds it): a marker posted unseen. The harmless suffix is the allow control: the same shape is not refused for itself
  const split = (suffix) => `printf 'claude-pipeline:review-' > ${BF}\ncat >> ${BF} <<EOF\n${suffix}\nEOF\n`;
  for (const site of GH_SITES) {
    assert.equal(decide(split('complete') + site(BF)), 'deny', `marker split | ${site(BF)}`);
    assert.equal(decide(split('finished') + site(BF)), 'allow', `harmless suffix | ${site(BF)}`);
  }
});

test('#1335: an unquoted heredoc body that the shell would expand keeps the body file unreadable', () => {
  // catches: the relaxed rule reading a body whose `$(...)`, `$VAR`, backtick or backslash makes the shell write other text than the guard sees
  // (a marker built by the expansion would then be posted unseen)
  for (const body of ['hi $(date)', 'hi $USER', 'hi ${USER}', 'hi `date`', 'a \\$b', 'tail \\', 'plain\nsecond line $X\nthird']) {
    for (const site of GH_SITES) assert.equal(decide(heredoc(body, '') + site(BF)), 'deny', `${body} | ${site(BF)}`);
  }
  // (one plain and one expanding unquoted heredoc on the line: the expanding one decides)
  assert.equal(decide(`cat > other.md <<EOF\nhi $USER\nEOF\n${heredoc('plain', '')}gh pr comment 5 --body-file ${BF}`), 'deny');
});

test('#1421: an expanding heredoc that runs only AFTER the gh read does not make the body file unreadable', () => {
  // catches: a later diagnostic `cat <<END ... $USER ... END` (stdout only, after the post) refusing an ordinary body file written by a plain heredoc and posted
  // before it, so the agent had to drop the diagnostic or rewrite the body for nothing
  const gh = 'gh pr comment 5 --body-file ' + BF;
  const later = 'cat <<END\nPosted by $USER\nEND\n';
  assert.equal(decide(heredoc('notes', '') + gh + '\n' + later), 'allow', 'newline');
  assert.equal(decide(heredoc('notes', '') + gh + '; ' + later), 'allow', ';');
  assert.equal(decide(heredoc('notes', '') + gh + ' && ' + later), 'allow', '&&');
  // (#1421 R2: a diagnostic on the right of `||` starts only after gh has exited, so it cannot change the body gh read)
  assert.equal(decide(heredoc('notes', '') + gh + ' || cat >&2 <<END\nComment failed for $USER\nEND\n'), 'allow', '||');
  // catches: skipping the body-file read whenever a later heredoc is present: a marker split over a printf and a plain heredoc append is on no line of the command,
  // so only the rebuilt file holds it (the harmless suffix is the allow control)
  const split = (suffix) => `printf 'claude-pipeline:review-' > ${BF}\ncat >> ${BF} <<EOF\n${suffix}\nEOF\n`;
  assert.equal(decide(split('complete') + gh + '\n' + later), 'deny', 'split marker, later heredoc');
  assert.equal(decide(split('finished') + gh + '\n' + later), 'allow', 'harmless suffix, later heredoc');
});

test('#1421: an expanding heredoc that can run BEFORE the gh read keeps the body file unreadable', () => {
  const gh = 'gh pr comment 5 --body-file ' + BF;
  const expanding = 'cat > ' + BF + ' <<END\nhi $USER\nEND\n';
  // catches: only the heredocs after gh being skipped by position text: one before it (alone, or after a plain write) writes text the shell expands
  assert.equal(decide(expanding + gh), 'deny', 'before gh');
  assert.equal(decide(heredoc('plain', '') + expanding + gh), 'deny', 'plain write, then an expanding rewrite, then gh');
  // catches: the same command order read as straight-line inside a loop, where the later write of one pass is read by the next pass's gh
  assert.equal(decide(heredoc('plain') + 'for i in 1 2; do ' + gh + '; cat > ' + BF + ' <<END\n$USER\nEND\ndone\n'), 'deny', 'loop');
  assert.equal(decide(heredoc('plain') + 'while true; do ' + gh + '; cat > ' + BF + ' <<END\n$USER\nEND\ndone\n'), 'deny', 'while loop');
  // catches: a later expanding rewrite that is a background job, a pipeline stage with gh, or in a group with it (their order is not provable)
  assert.equal(decide(heredoc('plain') + gh + ' &\ncat > ' + BF + ' <<END\n$USER\nEND\n'), 'deny', 'gh in the background');
  assert.equal(decide(heredoc('plain') + gh + ' | cat <<END\n$USER\nEND\n'), 'deny', 'pipeline with gh');
  assert.equal(decide(heredoc('plain') + '{ ' + gh + '; cat > ' + BF + ' <<END\n$USER\nEND\n} &\n'), 'deny', 'backgrounded group');
  assert.equal(decide(heredoc('plain') + '( ' + gh + '; cat > ' + BF + ' <<END\n$USER\nEND\n)\n'), 'deny', 'subshell');
  // catches: reading `||` as proof of order in both directions: an expanding rewrite on the left of `||` runs before gh, so it still refuses
  assert.equal(decide(heredoc('plain', '') + 'cat > ' + BF + ' <<END || true\nhi $USER\nEND\n' + gh), 'deny', 'expanding write with || true, then gh');
  assert.equal(decide(heredoc('plain', '') + 'false || cat > ' + BF + ' <<END\n$USER\nEND\n' + gh), 'deny', '|| write before gh');
  // catches: a heredoc on a group closer or on `fi` / `esac` (the shell feeds it to the whole group before its commands run, but the parser lists it after gh)
  assert.equal(decide('{ cat > ' + BF + '; ' + gh + '; } <<END\n$USER\nEND\n'), 'deny', 'heredoc on a group closer');
  assert.equal(decide('if true; then cat > ' + BF + '; ' + gh + '; fi <<END\n$USER\nEND\n'), 'deny', 'heredoc on fi');
  // catches: a multi-command group in the stage after gh (its `;` hides the shared pipeline), and gh in a group that is an earlier stage
  assert.equal(decide(heredoc('plain') + gh + ' | { true; cat > ' + BF + ' <<END\n$USER\nEND\n}\n'), 'deny', 'later pipe stage group');
  assert.equal(decide(heredoc('plain') + '{ ' + gh + '; true; } | cat > ' + BF + ' <<END\n$USER\nEND\n'), 'deny', 'gh in an earlier pipe stage group');
  // catches: a function that rewrites the file and is called before gh (its body sits after the call in the text, or before it: both refused)
  assert.equal(decide(heredoc('plain') + 'f() {\ncat > ' + BF + ' <<END\n$USER\nEND\n}\nf\n' + gh + '\n'), 'deny', 'function called before gh');
  // catches: gh judged inside a nested frame (sh -c / eval), where the line's later heredocs are not ordered against it
  assert.equal(decide(heredoc('plain') + 'sh -c "' + gh + '"\ncat > ' + BF + ' <<END\n$USER\nEND\n'), 'deny', 'sh -c');
});

test('#663: a body file written earlier on the line is still refused when its text may hold a marker or cannot be known', () => {
  const marked = [
    heredoc(MARKER), // (the text holds the review-complete marker)
    heredoc('<!-- claude-pipeline:triage v1 -->'), // (the triage marker)
    `printf '${MARKER}' > ${BF}\n`, // (printf before it)
    `printf 'claude-pipeline:review-' > ${BF}\nprintf 'complete' >> ${BF}\n`, // (a marker split over an append)
    heredoc('plain') + `printf '${MARKER}' >> ${BF} &\n`, // (a backgrounded append with a marker)
    heredoc('plain') + `printf '${MARKER}' >> ${BF}\n`, // (an appending write with a marker)
  ];
  const unknown = [
    heredoc('hi $(date)', ''), // (an unquoted heredoc: the shell fills in the text)
    heredoc('hi $USER', ''),
    `eval "$BUILD"\n${heredoc('plain')}`.replace(`cat > ${BF}`, `cat > ${BF}.other`), // (an eval that may write the file; the heredoc names another file)
    `somecmd --out ${BF}\n`, // (a program the guard does not model, handed the file name)
    `${heredoc('plain')}eval "$BUILD"\n`, // (an eval between the write and the post may rewrite the file)
  ];
  for (const w of [...marked, ...unknown]) {
    for (const site of GH_SITES) assert.equal(decide(w + site(BF)), 'deny', `${w} | ${site(BF)}`);
  }
});

test('#663: a marker written to the body file AFTER the gh command is not what is posted', () => {
  // catches: over-refusing a later write (the body is read before it exists), which would keep the old refusal for ordinary chains
  assert.equal(decide(`${heredoc('plain')}gh pr comment 5 --body-file ${BF}\nprintf '${MARKER}' >> ${BF}`), 'deny'); // (the marker is on the line itself: refused as any marker text)
  // (a marker-free command line that copies a marked file over the body AFTER the post: only a later write counted among the body's candidates would refuse it)
  assert.equal(decide(`${heredoc('plain')}gh pr comment 5 --body-file ${BF}\ncp marked.md ${BF}`), 'allow');
});

test('#663: an existing clean body file is still posted after an unrelated command or a write that may be skipped', () => {
  // catches: refusing a file that is on disk because an unmodelled command (`git push`) or an optional (&&) write precedes the post
  mkdirSync(join(dir, 'out'), { recursive: true });
  writeFileSync(join(dir, 'out', 'body.md'), 'earlier post\n');
  assert.equal(decide('git push -u origin agent/x && gh pr create --title t --body-file plain.md'), 'allow');
  assert.equal(decide('uname -s && gh pr comment 5 --body-file plain.md'), 'allow');
  assert.equal(decide("mkdir -p out && cat > out/body.md <<'EOF'\nfresh text\nEOF\ngh pr comment 5 --body-file out/body.md"), 'allow');
  assert.equal(decide("mkdir -p out && cat > out/body.md <<'EOF'\nfresh text\nEOF\ngh api repos/o/r/issues/5/comments --input out/body.md"), 'allow');
  // (and a marker in that optional write is still refused)
  assert.equal(decide(`mkdir -p out && cat > out/body.md <<'EOF'\n${MARKER}\nEOF\ngh pr comment 5 --body-file out/body.md`), 'deny');
});

test('#663: each text a request file may hold must name a non-main branch for a contents write', () => {
  // catches: a branch named by one possible payload of a file written twice authorizing the other (which has none, so GitHub commits to the default branch)
  const put = (f) => `gh api -X PUT repos/o/r/contents/x --input ${f}`;
  const write = (body) => `cat > req663.json <<'EOF'\n${body}\nEOF\n`;
  const withBranch = '{"message":"m","content":"eA==","branch":"feature"}';
  const without = '{"message":"m","content":"eA=="}';
  assert.equal(decide(write(withBranch) + write(without) + put('req663.json')), 'deny');
  assert.equal(decide(write(without) + write(withBranch) + put('req663.json')), 'deny');
  assert.equal(decide(write(withBranch) + put('req663.json')), 'allow');
});

test('#663: with --input a -f branch field is only a query parameter, the body decides the branch', () => {
  // catches: `--input req.json -f branch=feature` allowed while the file body says "branch":"main" (gh sends the body, the field goes to the query string)
  const write = (body) => `cat > req663.json <<'EOF'\n${body}\nEOF\n`;
  const put = (extra) => `gh api -X PUT repos/o/r/contents/x --input req663.json ${extra}`;
  const toMain = '{"message":"m","content":"eA==","branch":"main"}';
  const without = '{"message":"m","content":"eA=="}';
  const toFeature = '{"message":"m","content":"eA==","branch":"feature"}';
  assert.equal(decide(write(toMain) + put('-f branch=feature')), 'deny');
  assert.equal(decide(write(toMain) + put('-F branch=feature')), 'deny');
  assert.equal(decide(write(without) + put('-f branch=feature')), 'deny');
  assert.equal(decide(write(toFeature) + put('-f branch=feature')), 'allow');
});

test('#663: with --input from stdin or an unreadable file, a -f branch field cannot name the branch', () => {
  // catches: `--input - -f branch=feature` (or a missing input file) allowed while the hidden body picks the default branch (the field is only a query parameter)
  const put = (input) => `gh api -X PUT repos/o/r/contents/x --input ${input} -f branch=feature`;
  assert.equal(decide(put('-')), 'deny');
  assert.equal(decide(put('/tmp/ew-663-missing/none.json')), 'deny');
  assert.equal(decide(`gh api -X PUT repos/o/r/contents/x --input - -F branch=feature`), 'deny');
});
