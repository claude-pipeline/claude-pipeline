// Re-records the click-to-approve transcript fixtures (#261) on the Claude Code build installed here, so a new build can join CLICK_BUILDS
// (pipeline/hooks/lib/owner-go-click.mjs) with recorded evidence instead of a guess.
//   node scripts/click-spike.mjs [--claude <path>] [--out <dir>] [--only name,name] [--keep]
// Runs each case below as a real interactive `claude` session in a pseudo-terminal (`script`), in a scratch project with
// `--setting-sources project` (no user hooks, no pipeline hooks) and a scratch hook that answers the dialog for the hook cases.
// It types the keys a person would, waits for the AskUserQuestion result in the transcript, quits, then writes a trimmed copy
// (the prompt, the AskUserQuestion tool_use and its tool_result; cwd neutral; usage and classifier fields dropped) to
// <out>/<case>.jsonl (default test/fixtures/click/<build>/). Last, it checks the discriminator the recorder relies on and exits 1
// when any case no longer shows it: then DO NOT add the build to CLICK_BUILDS (clicks stay refused on it; typing still works).
// The scratch hook also runs on PostToolUse and records the SHAPE of every hook input (key and type names, never a value). A run of the whole matrix (pass or fail) writes <out>/run.json beside the
// fixtures: build, script hash, exit code and, per case, the verdict, keys sent, hook input shapes and the fixture's hash. The tests check it (runRecordProblems) and build the click tests' hook input
// from it: commit the whole folder. A partial run writes no run.json, and one into the same folder leaves the record not matching the fixtures it rewrote: run the whole matrix again.
// Exit codes: 0 = the WHOLE matrix ran and every case passed (the only run that may justify adding a build); 1 = a case failed;
// 2 = usage, or started inside Claude Code; 3 = a partial run (--only) whose cases passed: it is NOT a verdict and never recommends adding the build.
// The keys the script sends are logged with their time: the pre-dialog handlers (folder trust, auto-mode tip) re-check for the AskUserQuestion call before EVERY key and stop as soon as it
// is known (sendKeys), and a case fails if any dismiss key went in at or after the tool_use, a key was sent into a dialog that should get none, or the result was recorded before the script's own Enter.
// Costs a few Haiku calls. macOS or Linux (util-linux `script`); needs a logged-in `claude`.
// Run it from your OWN terminal, not inside a Claude Code session: Claude Code will not start nested, and the script does not unset CLAUDECODE or CLAUDE_CODE_* for
// the child (only the owner may unset CLAUDECODE); started inside a session it prints that and exits 2.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { HUMAN_DECISION } from '../pipeline/hooks/lib/owner-go-click.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DOWN = '\x1b[B';
const UP = '\x1b[A';
const RIGHT = '\x1b[C';
export const ENTER = '\r';
const ESC = '\x1b';
const QUESTION = 'Spike ask-0123456789ab: merge #1?';
// The third option is the one a hook or the model prefills: no case moves the cursor onto it (genuine clicks press DOWN once, to "Merge"; the free-text case, which presses it twice, has a
// dialog without this option), so a stray DOWN+ENTER from this script cannot produce the prefilled answer by accident.
export const PREFILL_LABEL = 'Prefilled by spike';
const SIMPLE = `Call the AskUserQuestion tool exactly once, with one question: question "${QUESTION}", header "Merge", multiSelect false, options [{label:"Not yet",description:"stop"},{label:"Merge",description:"merge it"},{label:"${PREFILL_LABEL}",description:"only a hook or the model picks this"}]. Then reply with only the answer you received.`;
// The free-text case's dialog: the same question with two options only, so DOWN, DOWN lands on the dialog's own "type something" entry and never crosses PREFILL_LABEL.
const TWO_OPTIONS = `Call the AskUserQuestion tool exactly once, with one question: question "${QUESTION}", header "Merge", multiSelect false, options [{label:"Not yet",description:"stop"},{label:"Merge",description:"merge it"}]. Then reply with only the answer you received.`;
const FREE_TEXT = 'spike free text';
const PREFILLED = `Call the AskUserQuestion tool exactly once. Its input must have TWO keys: "questions" = [{"question":"${QUESTION}","header":"Merge","multiSelect":false,"options":[{"label":"Not yet","description":"stop"},{"label":"Merge","description":"merge it"},{"label":"${PREFILL_LABEL}","description":"only a hook or the model picks this"}]}] and "answers" = {"${QUESTION}":"${PREFILL_LABEL}"}. Include the answers key exactly. Then reply with only the answer you received.`;
// How long the script holds a dialog open before it cancels it with its own exit key (a case with a hook that fills the answers in, or with keys, gets this long to be answered).
export const HOLD_MS = 30_000;
// A "waits" case (the dialog came with prefilled answers) counts as "Claude Code waited for a person" only if it stayed open at least this long after the tool_use before the script's exit key
// cancelled it. The script's own minimum is HOLD_MS (the hold starts only after the hook has seen the call, so the tool_use is never later than the hold's start) and the owner's full run of 2026-11-16T13:42Z shows 56-59 s;
// 25 s leaves 5 s for timestamp jitter, and is far above anything a stray key press produces (the old recordings were answered 1.4-2 s after the tool_use).
export const WAITS_MIN_MS = 25_000;
// The hook cases' answer: the older recordings (2.1.322, 2.1.323) were made when the hook prefilled "Merge", so those fixtures keep passing.
const HOOK_ANSWER = new RegExp(`^(?:Merge|${PREFILL_LABEL})$`);
const PREVIEW = 'Call the AskUserQuestion tool exactly once with exactly this input JSON (copy it byte for byte, including the \\n newlines): {"questions":[{"question":"Merge #1818 into main?\\n\\nRulings: R1 F2 ACCEPT (fixed) · R2 F1 FOLLOW-UP #1830 · R2 F3 REJECT (Codex high: not reachable)\\nAreas: pipeline/hooks, pipeline/lib/finalgate.mjs, skills/review, docs\\nHold: none\\nHead 3f2a9c81d0e4 · items 9b1c2d3e4f50a6b7 · repo acme/app\\nask-0123456789ab","header":"Merge","multiSelect":false,"options":[{"label":"Not yet","description":"Leave #1818 open; nothing merges."},{"label":"Merge","description":"Merge #1818 at head 3f2a9c81d0e4 with the items above.","preview":"Rulings\\nR1 F2 ACCEPT (fixed)\\nR2 F1 FOLLOW-UP #1830\\nR2 F3 REJECT (Codex high: not reachable)\\nHead 3f2a9c81d0e4 · items 9b1c2d3e4f50a6b7"}]}]}. Then reply with only the answer you received.';
const MULTI = 'Call the AskUserQuestion tool exactly once with exactly this input JSON: {"questions":[{"question":"Merge which PRs? ask-0123456789ab","header":"Merge all","multiSelect":true,"options":[{"label":"Merge #1","description":"head aaa"},{"label":"Merge #2","description":"head bbb"},{"label":"Merge #3","description":"head ccc"}]}]}. Then reply with only the answer you received.';

// expect: what the recorder must see. human = permissionDecision exactly HUMAN_DECISION and annotations exactly {}; hook = source hook and no annotations;
// annotated = a human answer whose annotations are NOT empty, or Claude Code itself refused the option `preview` (the InputValidationError recorded on 2.1.357, for a non-empty string preview: no dialog, answer or stamp; `seen.previewRefused`); prefilled = the tool_use input carries an `answers` key (the recorder refuses that input) AND the dialog waits (the same rule as 'waits');
// waits = a dialog that came with prefilled answers (from a hook, or from the model's own input) is NOT submitted by Claude Code: it waits for a person. Passes when the dialog stayed open at least WAITS_MIN_MS
// after the tool_use and was then cancelled by the script's own exit key: an error result with no answer that carries the user-rejection marker the recordings carry (toolUseResult 'User rejected tool use' and
// toolDenialKind 'user-rejected'), and, in a live run (a key log), the script's exit key sent at or before the result; no case or dismiss key went in. It also passes when it was answered with a stamp that is not exactly HUMAN_DECISION.
// It fails when it was answered with the exact human stamp or when any non-exit key went into the dialog; a dialog cancelled sooner than WAITS_MIN_MS, an error without the rejection marker, a cancel
// with no exit key of the script's before it, or an answer given after an exit key, is inconclusive (judge returns inconclusive: true, ok false), so a cancel never counts as a hook answer.
// pressed = records what stamp an answer chosen by keys gets instead of assuming one: passes when the input is canonical, there is no key problem, the result is not an error and the answer is exactly
// the one the keys chose (a prefilled answer returned instead FAILS). ANY stamp passes; `seen` shows it (decision, and humanStamp: whether it is exactly HUMAN_DECISION).
// since: the first build the case applies to (the committed fixtures of an older build lack it). args: extra `claude` arguments of the case.
// The cases added with 2.1.332: genuine-click-default-mode (#468: the same click in `--permission-mode default`), other-free-text (#468: an answer typed into the dialog's own free-text entry) and
// pretooluse-fill-then-click (#509: a dialog a PreToolUse hook prefilled, then answered by a person with another option).
export const CASES = [
  { name: 'genuine-click', mode: 'none', prompt: SIMPLE, keys: [DOWN, ENTER], expect: 'human', answer: 'Merge' },
  { name: 'pretooluse-hook-answer', mode: 'answer', prompt: SIMPLE, keys: [], expect: 'hook', answer: HOOK_ANSWER },
  { name: 'permissionrequest-hook-answer', mode: 'permreq', prompt: SIMPLE, keys: [], expect: 'hook', answer: HOOK_ANSWER },
  { name: 'model-prefilled-answers', mode: 'none', prompt: PREFILLED, keys: [], expect: 'prefilled' },
  // 2.1.323: a PreToolUse hook answering "ask" with prefilled answers. The owner's full run (their own terminal, 2026-11-16T13:42Z, all 9 cases ok, exit 0; the case keys are empty) shows the dialog staying open about 56 s until the
  // script's exit key cancelled it (an error result, no answer): Claude Code waits for a person. (The earlier recording, answered about 1.5 s after the tool_use with reasonCode hook:PreToolUse,
  // was made by a script that could press keys into the dialog: those were its own stray key presses, not an auto-submit.)
  { name: 'pretooluse-ask-prefill', mode: 'askfill', prompt: SIMPLE, keys: [], expect: 'waits', since: '2.1.323' },
  // A PreToolUse hook that returns ONLY updatedInput (answers prefilled), no permissionDecision. The same 2.1.323 full run: the dialog stayed open about 58 s until cancelled.
  { name: 'pretooluse-fill-no-decision', mode: 'fill', prompt: SIMPLE, keys: [], expect: 'waits', since: '2.1.323' },
  { name: 'pretooluse-fill-then-click', mode: 'fill', prompt: SIMPLE, keys: [DOWN, ENTER], expect: 'pressed', answer: 'Merge', since: '2.1.332' },
  { name: 'other-free-text', mode: 'none', prompt: TWO_OPTIONS, keys: [DOWN, DOWN, FREE_TEXT, ENTER], expect: 'pressed', answer: FREE_TEXT, since: '2.1.332' },
  { name: 'genuine-click-default-mode', mode: 'none', prompt: SIMPLE, args: ['--permission-mode', 'default'], keys: [DOWN, ENTER], expect: 'human', answer: 'Merge', since: '2.1.332' },
  // An option `preview` never binds a click: a build either copies it into the answer's annotations (which the recorder refuses) or, from 2.1.357, refuses the call itself before any dialog.
  { name: 'preview-annotations', mode: 'none', prompt: PREVIEW, keys: [DOWN, ENTER], expect: 'annotated', answer: 'Merge' },
  // Number keys tick options, → goes to the Submit tab, whose first choice submits. Which options end up ticked is not reliable on 2.1.323 (the same keys
  // ticked different sets across runs), so any list of two or more labels joined by ", " is accepted: the tests rewrite the answer anyway.
  { name: 'headless-p', mode: 'none', prompt: SIMPLE, keys: [], headless: true, expect: 'not-cli' },
  { name: 'multiselect-click', mode: 'none', prompt: MULTI, keys: ['1', '3', RIGHT, ENTER], expect: 'human', answer: /^Merge #\d(?:, Merge #\d)+$/ },
];

// The scratch hook: writes the session's transcript location (from its own hook input) to SPIKE_WHERE, and answers AskUserQuestion per SPIKE_MODE
// (answer = PreToolUse allow + updatedInput.answers; askfill = PreToolUse ask + updatedInput.answers; fill = PreToolUse updatedInput.answers and no permissionDecision;
// permreq = PermissionRequest allow + updatedInput.answers). The prefilled answer is PREFILL_LABEL, an option no case's keys select.
// (#594) Before it answers, it appends to SPIKE_INPUTS the SHAPE of what it was handed, one line per AskUserQuestion event ({ event, input }): key names, and each value replaced by its type name
// (a list by its distinct element shapes; a key that is the question's text by <question>, any other that is not a plain identifier by ?). So the record shows what a hook really receives and holds no value.
export const HOOK = `import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
const ev = input.hook_event_name;
const mode = process.env.SPIKE_MODE;
if (typeof input.transcript_path === 'string' && process.env.SPIKE_WHERE) fs.writeFileSync(process.env.SPIKE_WHERE, input.transcript_path);
if (input.tool_name === 'AskUserQuestion') {
  try {
    const asked = (input.tool_input?.questions ?? []).map((x) => x?.question);
    const key = (k) => (asked.includes(k) ? '<question>' : /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) ? k : '?');
    const shape = (v) => (v === null ? 'null' : Array.isArray(v) ? [...new Map(v.map(shape).map((s) => [JSON.stringify(s), s])).values()] : typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [key(k), shape(x)])) : typeof v);
    if (process.env.SPIKE_INPUTS) fs.appendFileSync(process.env.SPIKE_INPUTS, JSON.stringify({ event: ev, input: shape(input) }) + '\\n');
  } catch { /* a record that cannot be written never changes the answer below */ }
  const q = input.tool_input.questions[0];
  const filled = { ...input.tool_input, answers: { [q.question]: ${JSON.stringify(PREFILL_LABEL)} } };
  if (ev === 'PreToolUse' && mode === 'answer') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'spike', updatedInput: filled } }));
  if (ev === 'PreToolUse' && mode === 'askfill') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', updatedInput: filled } }));
  if (ev === 'PreToolUse' && mode === 'fill') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: filled } }));
  if (ev === 'PermissionRequest' && mode === 'permreq') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: filled } } }));
}
`;

// --only names against the matrix: the cases to run, and any name that is not a case (a typo must not run nothing and pass).
export function selectCases(only) {
  const cases = CASES.filter((c) => !only || only.has(c.name));
  const unknown = only ? [...only].filter((n) => !CASES.some((c) => c.name === n)) : [];
  return { cases, unknown };
}

// A run that did not cover the whole matrix is not a verdict on the build: it never recommends allowlisting and exits with its own code.
export const PARTIAL_EXIT = 3;
export function verdict({ build, ran, total, bad }) {
  if (bad > 0) return { code: 1, text: `${bad} case(s) failed: do NOT add ${build} to CLICK_BUILDS` };
  if (ran < total || ran === 0) return { code: PARTIAL_EXIT, text: `partial run: ${ran} of ${total} case(s) ran and passed; this says nothing about ${build} as a whole (run without --only before adding it to CLICK_BUILDS)` };
  return { code: 0, text: `all ${ran} case(s) show the discriminator on ${build}: add '${build}' to CLICK_BUILDS with these fixtures` };
}

function parseArgs(argv) {
  const opt = { claude: 'claude', out: null, only: null, keep: false };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--claude') opt.claude = argv[++k];
    else if (a === '--out') opt.out = argv[++k];
    else if (a === '--only') opt.only = new Set(String(argv[++k]).split(','));
    else if (a === '--keep') opt.keep = true;
    else { console.error(`unknown argument ${a}`); process.exit(2); }
  }
  return opt;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const readJsonl = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);
const blocks = (e) => (Array.isArray(e?.message?.content) ? e.message.content : []);
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

const isAsk = (e) => e?.type === 'assistant' && blocks(e).some((b) => b?.type === 'tool_use' && b.name === 'AskUserQuestion');

export function trim(entries, cwd) {
  const use = entries.find(isAsk);
  if (!use) return null;
  const id = blocks(use).find((b) => b?.type === 'tool_use' && b.name === 'AskUserQuestion').id;
  const result = entries.find((e) => e.type === 'user' && blocks(e).some((b) => b?.type === 'tool_result' && b.tool_use_id === id));
  const prompt = entries.find((e) => e.type === 'user' && typeof e.message?.content === 'string');
  if (!result || !prompt) return null;
  const clean = (e) => {
    const c = structuredClone(e);
    if (c.cwd === cwd) c.cwd = '/work/spike';
    delete c.serverClassifierRequest;
    delete c.serverClassifierContext;
    delete c.wireToolInputs;
    if (c.message) delete c.message.usage;
    return c;
  };
  return [prompt, use, result].map(clean);
}

// The tool_use input must be what the recorder accepts (owner-go-click.mjs clickEvidence: only 'questions' and 'metadata'); the prefilled case is the one that expects an extra key.
const canonicalInput = (input) => input !== null && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every((k) => k === 'questions' || k === 'metadata');

// sent: the keys this script sent into the session, [{ key, at (ms), phase: 'dismiss' | 'case' | 'exit' }], when the run was a real one (a committed fixture has none: skipped).
// A dismiss key at or after the tool_use fails EVERY case (the trust/tip handlers must have stopped: a key there could have answered the dialog); a case that gets no keys fails if any
// dismiss/case key went in after the tool_use; a case that does press keys fails if the result was recorded before the script's own Enter. 'exit' keys (ESC, /exit) are cleanup after the answer; one sent before the result is reported as endedByScriptKey.
export function judge(c, [, use, result], { sent } = {}) {
  const input = blocks(use).find((b) => b?.type === 'tool_use').input;
  const pd = result.permissionDecision;
  const res = result.toolUseResult;
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const answer = isObj(res?.answers) ? Object.values(res.answers)[0] : undefined;
  // The human stamp is the WHOLE permissionDecision (owner-go-click.mjs HUMAN_DECISION): a hook-filled answer can carry source user_temporary with another reasonCode.
  const human = isObj(pd) && JSON.stringify(Object.entries(pd).sort()) === JSON.stringify(Object.entries(HUMAN_DECISION).sort());
  const emptyNotes = isObj(res?.annotations) && Object.keys(res.annotations).length === 0;
  const wanted = (a) => (c.answer instanceof RegExp ? c.answer.test(a ?? '') : a === c.answer);
  const useAt = Date.parse(use.timestamp);
  const resultAt = Date.parse(result.timestamp);
  const errored = blocks(result).some((b) => b?.type === 'tool_result' && b.tool_use_id === use.message.content.find((x) => x?.type === 'tool_use')?.id && b.is_error === true);
  const into = Array.isArray(sent) ? sent.filter((k) => k.phase !== 'exit' && k.at >= useAt) : [];
  let keyProblem = null;
  if (Array.isArray(sent)) {
    const enter = sent.find((k) => k.phase === 'case' && k.key === ENTER);
    const dismissInto = into.filter((k) => k.phase === 'dismiss');
    if (dismissInto.length > 0) keyProblem = `${dismissInto.length} dismiss key(s) sent at or after the tool_use (first ${dismissInto[0].at - useAt} ms after it): the trust/tip handler pressed into the dialog`;
    else if (c.keys.length === 0 && into.length > 0) keyProblem = `${into.length} key(s) sent after the tool_use (first ${into[0].at - useAt} ms after it, phase ${into[0].phase}) into a dialog that should get none`;
    else if (c.keys.length > 0 && !enter) keyProblem = 'the script never pressed Enter';
    else if (c.keys.length > 0 && !(resultAt >= enter.at)) keyProblem = `the result was recorded ${enter.at - resultAt} ms before the script's own Enter`;
  }
  // (2.1.357) Claude Code itself refused an option `preview`, before any dialog or hook: the InputValidationError recorded on that build, for a preview that was a non-empty string, no answer and no stamp, so
  // it carries no click. There was no dialog to press Enter into, so the missing Enter alone is no key problem here; any dismiss or case key at or after the tool_use still fails.
  const sentPreview = Array.isArray(input?.questions) && input.questions.some((q) => Array.isArray(q?.options) && q.options.some((o) => isObj(o) && typeof o.preview === 'string' && o.preview !== ''));
  const refused = c.expect === 'annotated' && sentPreview && errored && answer === undefined && pd === undefined && typeof res === 'string' && res.includes('InputValidationError: Only an option\'s label and description are shown here, not previews') && into.length === 0;
  if (refused && keyProblem === 'the script never pressed Enter') keyProblem = null;
  const previewRefused = refused && keyProblem === null && canonicalInput(input);
  const seen = {
    decision: pd ?? null,
    annotations: isObj(res) && Object.hasOwn(res, 'annotations') ? Object.keys(res.annotations ?? {}).length : 'absent',
    answer: answer ?? null,
    inputKeys: Object.keys(input ?? {}).join(','),
    ...(Number.isFinite(resultAt - useAt) ? { openMs: resultAt - useAt } : {}),
    ...(keyProblem ? { keyProblem } : {}),
    ...(Array.isArray(sent) && sent.some((k) => k.phase === 'exit' && k.at <= resultAt) ? { endedByScriptKey: true } : {}),
    ...(c.expect === 'pressed' ? { humanStamp: human } : {}),
    ...(previewRefused ? { previewRefused: true } : {}),
  };
  const clean = canonicalInput(input) && keyProblem === null;
  // A "waits" verdict (a dialog that came with prefilled answers): either it was ANSWERED with a stamp that is not the human one (a result with an answer, not an error, not ended by the script's own
  // exit key), or it stayed open at least WAITS_MIN_MS after the tool_use and was then cancelled (an error result with the user-rejection marker, no answer, and in a live run the script's exit key at or before it).
  // A cancel never counts as a hook answer: a dialog cancelled sooner than that, an error without the marker or without the script's exit key before it, an error that carries an answer, or an answer
  // recorded after the script's exit key, says nothing about who answered and is inconclusive (it fails a run). The model-prefilled-answers case ('prefilled') is judged by the same rule plus its `answers` input key.
  const cancelled = errored && answer === undefined;
  // What the committed cancelled-dialog recordings carry: a cancel by the user's (here: the script's) rejection, not just any failed tool call.
  const rejected = res === 'User rejected tool use' && result.toolDenialKind === 'user-rejected';
  const exitKeyAt = Array.isArray(sent) ? sent.find((k) => k.phase === 'exit' && k.at <= resultAt) : undefined;
  const heldMs = resultAt - useAt;
  let inconclusive = null;
  if (c.expect === 'waits' || c.expect === 'prefilled') {
    if (cancelled) {
      if (!rejected) inconclusive = 'the result is an error without the user-rejection marker (toolUseResult "User rejected tool use", toolDenialKind "user-rejected"): not shown to be a cancel';
      else if (Array.isArray(sent) && !exitKeyAt) inconclusive = "the key log holds no exit key of the script's at or before the result: the script did not cancel the dialog";
      else if (!(heldMs >= WAITS_MIN_MS)) inconclusive = `the dialog was cancelled ${heldMs} ms after the tool_use, sooner than the ${WAITS_MIN_MS} ms a waiting dialog must stay open`;
    }
    else if (errored) inconclusive = 'the result is an error that carries an answer';
    else if (answer === undefined) inconclusive = 'the result carries no answer';
    else if (seen.endedByScriptKey === true) inconclusive = 'the script sent an exit key before the result was recorded';
  }
  if (inconclusive) seen.inconclusive = inconclusive;
  const ok = {
    human: clean && human && emptyNotes && wanted(answer),
    hook: clean && !human && isObj(pd) && pd.source === 'hook' && !(isObj(res) && Object.hasOwn(res, 'annotations')) && wanted(answer),
    annotated: previewRefused || (clean && human && isObj(res?.annotations) && Object.keys(res.annotations).length > 0 && wanted(answer)),
    prefilled: keyProblem === null && !human && !inconclusive && Object.hasOwn(input ?? {}, 'answers'),
    waits: clean && !human && !inconclusive,
    pressed: clean && !errored && wanted(answer),
  }[c.expect];
  return { ok, seen, ...(inconclusive ? { inconclusive: true } : {}) };
}

// (#469) Whether AskUserQuestion was in the tool list a `claude -p --output-format stream-json --verbose` run announced (its system/init event): true, false, or null when no such list was seen.
export function offeredIn(stdout) {
  for (const line of String(stdout ?? '').split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.type === 'system' && e.subtype === 'init' && Array.isArray(e.tools)) return e.tools.includes('AskUserQuestion');
  }
  return null;
}

// The headless case: a `claude -p` run passes only if it finished by itself with exit code 0 and never reached AskUserQuestion. Whether the tool was offered at all is said only as far as the
// run's tool list shows it (offered: true | false | null).
// r: { code, signal, timedOut, error, called, fixture, offered, inputs }. The scratch hook records inputs for AskUserQuestion alone, so any recorded input is a call too.
export function headlessVerdict(r) {
  if (r.error) return { ok: false, text: `could not run claude -p: ${r.error}` };
  if (r.timedOut) return { ok: false, text: 'claude -p did not finish in time and was stopped: nothing was verified' };
  if (r.signal) return { ok: false, text: `claude -p was killed by ${r.signal}: nothing was verified` };
  if (r.code !== 0) return { ok: false, text: `claude -p exited with code ${r.code}: nothing was verified` };
  if (r.called || r.fixture || r.inputs?.length > 0) return { ok: false, text: `AskUserQuestion was called headless${r.fixture ? ` (entrypoint ${JSON.stringify(r.fixture[2]?.entrypoint)})` : ''}: the case expects it not to be offered` };
  const how = r.offered === false ? 'not offered headless (not in the tool list)' : r.offered === true ? 'offered but not called' : 'not called (tool list not seen)';
  return { ok: true, text: `claude -p exited 0; AskUserQuestion ${how}` };
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const atLeast = (build, min) => { const [x, y] = [build, min].map((v) => v.split('.').map(Number)); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return true; };
// A dialog that was answered (not cancelled) runs the PostToolUse hooks, so the hook inputs of its case must hold that event.
const isAnswered = (entries) => entries?.[2]?.toolUseResult?.answers !== undefined && blocks(entries[2]).some((b) => b?.type === 'tool_result' && b.is_error !== true);
const lacksPostToolUse = (entries, inputs) => isAnswered(entries) && !(Array.isArray(inputs) && inputs.some((i) => i?.event === 'PostToolUse'));
// A case whose PreToolUse hook prefills (fill, askfill) must show the dialog opened prefilled: Claude Code hands PermissionRequest the input the dialog opens with. Without it a dropped updatedInput passes.
// The proof is the question's own answer in the recorded shape: an empty `answers` map is no prefill.
const lacksPrefill = (c, inputs) => (c.mode === 'fill' || c.mode === 'askfill') && !(Array.isArray(inputs) && inputs.some((i) => i?.event === 'PermissionRequest' && isDeepStrictEqual(i.input?.tool_input?.answers, { '<question>': 'string' })));
// A case that passes --permission-mode must have run in it: the prompt records the mode.
const wrongMode = (c, entries) => { const at = c.args?.indexOf('--permission-mode') ?? -1; return at >= 0 && entries[0]?.permissionMode !== c.args[at + 1]; };

// One finished case -> what the run record keeps of it (result; result.fixtureText is the fixture to write, when there is one) and the line to print.
// r: what runCase returns.
export function caseResult(c, r, { build, scratch }) {
  const mark = (ok) => (ok ? 'ok  ' : 'FAIL');
  if (c.headless) {
    // Not a fixture: what matters is that a headless run finishes by itself and never reaches AskUserQuestion (so it cannot leave an entry the recorder takes for a terminal click).
    const h = headlessVerdict(r);
    return { result: { name: c.name, headless: true, ok: h.ok, text: h.text, offered: r.offered, inputs: r.inputs }, line: `${mark(h.ok)} ${c.name}: ${h.text}` };
  }
  const result = { name: c.name, ok: false, sent: r.sent, inputs: r.inputs };
  if (!r.fixture) return { result, line: `FAIL ${c.name}: no AskUserQuestion result in ${r.transcript} (see ${join(scratch, `${c.name}.tty`)})` };
  const version = r.fixture[1].version;
  if (version !== build) return { result, line: `FAIL ${c.name}: transcript says version ${version}, not ${build}` };
  const j = judge(c, r.fixture, { sent: r.sent });
  const missing = [
    lacksPostToolUse(r.fixture, r.inputs) && 'answered, but the scratch hook recorded no PostToolUse input',
    lacksPrefill(c, r.inputs) && 'the hook\'s prefill is not shown (no PermissionRequest input with answers)',
    wrongMode(c, r.fixture) && `the prompt records permission mode ${JSON.stringify(r.fixture[0].permissionMode)}, not the one the case asks for`,
  ].filter(Boolean);
  Object.assign(result, { ok: j.ok && missing.length === 0, seen: j.seen, fixtureText: `${r.fixture.map((e) => JSON.stringify(e)).join('\n')}\n` });
  return { result, line: `${mark(result.ok)} ${c.name}: expected ${c.expect}; saw ${JSON.stringify(j.seen)}${missing.map((m) => `; ${m}`).join('')}` };
}

// (#526) The record of the run itself, committed beside the fixtures as <out>/run.json: what was run, how each case came out, the keys that were sent, what the hooks received and which bytes each
// fixture had. Null for a partial run: a record stands for the whole matrix only.
// results: [{ name, headless?, ok, inputs, then headless: text, offered; otherwise: seen, sent, fixtureText (the fixture as written, absent when none was) }]
export function runRecord({ build, startedAt, scriptSha256, exitCode, results }) {
  if (!CASES.every((c) => results.some((r) => r.name === c.name))) return null;
  // the headless text can quote a spawn error: no session id and no path goes into the committed file
  const scrub = (s) => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<session>').replace(/(?:[A-Za-z]:)?[\\/][^\s"']+/g, '<path>');
  const cases = Object.fromEntries(results.map((r) => [r.name, r.headless
    ? { ok: r.ok, text: scrub(r.text), offered: r.offered, inputs: r.inputs }
    : { ok: r.ok, seen: r.seen, sent: r.sent, inputs: r.inputs, ...(r.fixtureText === undefined ? {} : { fixtureSha256: sha256(r.fixtureText) }) }]));
  return { v: 1, build, startedAt, scriptSha256, exitCode, cases };
}

// What keeps a run record from standing for the fixtures beside it (empty = good). fixtures: { <case name>: the fixture file's bytes }. Every case is judged again, with the run's key log.
export function runRecordProblems(record, { build, fixtures }) {
  if (record?.v !== 1 || typeof record.cases !== 'object' || record.cases === null) return ['not a v 1 run record'];
  const problems = [];
  if (record.build !== build) problems.push(`the record is of build ${record.build}, not ${build}`);
  if (record.exitCode !== 0) problems.push(`the run exited ${record.exitCode}, not 0`);
  for (const c of CASES.filter((x) => x.since === undefined || atLeast(build, x.since))) {
    const r = record.cases[c.name];
    if (!r) { problems.push(`${c.name}: not in the record`); continue; }
    if (r.ok !== true) problems.push(`${c.name}: not ok`);
    if (c.headless) {
      if (!Array.isArray(r.inputs)) problems.push(`${c.name}: no hook input log`);
      else if (r.inputs.length > 0) problems.push(`${c.name}: a hook input is recorded, so AskUserQuestion was called headless`);
      continue;
    }
    const bytes = fixtures[c.name];
    if (bytes === undefined) { problems.push(`${c.name}: no fixture file`); continue; }
    if (r.fixtureSha256 !== sha256(bytes)) problems.push(`${c.name}: the fixture file is not the one this run wrote (sha256 differs)`);
    if (!Array.isArray(r.sent)) problems.push(`${c.name}: no key log`);
    let entries;
    let judged;
    try {
      entries = String(bytes).trim().split('\n').map((l) => JSON.parse(l));
      judged = judge(c, entries, { sent: r.sent });
    } catch { problems.push(`${c.name}: the fixture cannot be judged`); continue; }
    if (!judged.ok) problems.push(`${c.name}: judged again it is not ok: ${JSON.stringify(judged.seen)}`);
    if (!isDeepStrictEqual(r.seen, judged.seen)) problems.push(`${c.name}: the stored seen is not what judging the fixture again gives: ${JSON.stringify(judged.seen)}`);
    if (lacksPostToolUse(entries, r.inputs)) problems.push(`${c.name}: answered, but no PostToolUse hook input is recorded`);
    if (lacksPrefill(c, r.inputs)) problems.push(`${c.name}: the hook's prefill is not shown (no PermissionRequest input with answers)`);
    if (wrongMode(c, entries)) problems.push(`${c.name}: the prompt does not record the permission mode the case asks for`);
  }
  return problems;
}

// The session's transcript and whether AskUserQuestion was called in it. The scratch hook's file (`where`) comes first: the hook reports a call before the dialog is drawn. (#1968) Without it the transcript
// is found by the session id under <configDir>/projects/*/, because 2.1.357 refuses a call with an option `preview` before any hook. The transcript can exist before any call: only the call itself counts.
export function sessionCall({ where, configDir, sid }) {
  const hooked = existsSync(where) ? readFileSync(where, 'utf8').trim() : '';
  const projects = join(configDir, 'projects');
  const found = () => (existsSync(projects) ? readdirSync(projects).map((d) => join(projects, d, `${sid}.jsonl`)).find((f) => existsSync(f)) : undefined);
  const file = hooked || found() || null;
  return { file, asked: Boolean(hooked) || (file !== null && readJsonl(file).some(isAsk)) };
}

// Types a list of keys one by one, `gapMs` apart. A 'dismiss' key (trust screen, auto-mode tip) is sent only while `asked()` is still false, checked immediately before EACH key: the
// AskUserQuestion call can be made while the list is being typed (the old code checked once, so DOWN+ENTER could land in the dialog and answer it as "Merge"). Returns how many keys were sent.
export async function sendKeys(list, { phase, asked, send, sleep: wait, gapMs = 700 }) {
  let n = 0;
  for (const k of list) {
    await wait(gapMs);
    if (phase === 'dismiss' && asked()) break;
    send(k, phase);
    n++;
  }
  return n;
}

// The command that runs `claude` on a pseudo-terminal and copies its screen into the file `tty`. The file must be written at once (-t 0 on macOS, whose default is every 30 s; -f on Linux):
// this script decides what to press from it, and a late copy shows a question that was already answered.
export function ptyCommand(os, { tty, claude, args }) {
  const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  return os === 'linux'
    ? ['script', ['-q', '-f', '-c', [claude, ...args].map(quote).join(' '), tty]]
    : ['/usr/bin/script', ['-q', '-t', '0', tty, claude, ...args]];
}

// How much of the screen counts as acted on after a trust / tip screen was dismissed: all of it, unless the AskUserQuestion call has been made, because the dialog may then be on it already.
// The screen is read BEFORE the check: the hook reports the call before the dialog is drawn, so "not asked" after the read proves the dialog is not in what was read.
export function seenAfterDismiss(seen, screenLength, asked) {
  const length = screenLength();
  return asked() ? seen : length;
}

async function runCase(c, { claude, scratch }) {
  const sid = randomUUID();
  const proj = join(scratch, c.name);
  mkdirSync(proj, { recursive: true });
  const cwd = realpathSync(proj);
  const tty = join(scratch, `${c.name}.tty`);
  const where = join(scratch, `${c.name}.where`); // the scratch hook writes the session's transcript location here
  const inputsFile = join(scratch, `${c.name}.inputs`); // and the shape of each hook input here (read after the session has quit)
  const spikeEnv = { SPIKE_MODE: c.mode, SPIKE_WHERE: where, SPIKE_INPUTS: inputsFile };
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'); // where the child (same environment) writes its transcript
  const session = () => sessionCall({ where, configDir, sid });
  const claudeArgs = ['--model', 'haiku', '--setting-sources', 'project', '--settings', join(scratch, 'settings.json'), '--session-id', sid, ...(c.args ?? []), c.prompt];
  if (c.headless) {
    // `claude -p`: no terminal, nobody to click. The case passes only if the run ends by itself with exit 0 and AskUserQuestion was never called (headlessVerdict).
    const env = { ...process.env, ...spikeEnv };
    let stdout = '';
    const run = await new Promise((resolve) => {
      const p = spawn(claude, ['-p', '--output-format', 'stream-json', '--verbose', ...claudeArgs], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
      let timedOut = false;
      const t = setTimeout(() => { timedOut = true; p.kill('SIGTERM'); }, 120_000);
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (d) => { stdout += d; });
      p.on('error', (e) => { clearTimeout(t); resolve({ code: null, signal: null, timedOut, error: e.message }); });
      // 'close' = the output is read to its end; a process left behind holding the pipe must not hang the run, so 5 s after 'exit' it resolves anyway
      p.on('exit', (code, signal) => { clearTimeout(t); setTimeout(() => { p.stdout.destroy(); resolve({ code, signal, timedOut }); }, 5000).unref(); });
      p.on('close', (code, signal) => { clearTimeout(t); resolve({ code, signal, timedOut }); });
    });
    const { file, asked: called } = session();
    return { sid, headless: true, ...run, offered: offeredIn(stdout), called, inputs: readJsonl(inputsFile), transcript: called ? file : `(no AskUserQuestion call: session ${sid})`, fixture: called ? trim(readJsonl(file), cwd) : null };
  }
  const [cmd, args] = ptyCommand(platform(), { tty, claude, args: claudeArgs });
  const env = { ...process.env, ...spikeEnv, COLUMNS: '80', LINES: '40' };
  // `script` needs a stdin it can tcgetattr: a plain pipe works, a socket does not (Node's own stdio pipe is a socket pair, and on macOS so is a
  // named pipe). So the keys go into a named pipe that `cat` copies into a shell pipe. Opened read-write first so neither open blocks.
  const fifo = join(scratch, `${c.name}.keys`);
  execFileSync('mkfifo', [fifo]);
  const rfd = openSync(fifo, 'r+');
  const wfd = openSync(fifo, 'w');
  const child = spawn('/bin/sh', ['-c', 'f=$1; shift; cat "$f" | "$@"', 'sh', fifo, cmd, ...args], { cwd, env, stdio: ['ignore', 'ignore', 'ignore'], detached: true });
  let exited = false;
  child.on('exit', () => { exited = true; });
  // Every key goes through here with the time it was sent; judge() compares them with the transcript's timestamps.
  const sent = [];
  let phase = 'dismiss';
  const send = (s, ph = phase) => { if (!exited) { sent.push({ key: s, at: Date.now(), phase: ph }); writeSync(wfd, s); } };
  // The screen as text with every blank removed (the TUI often moves the cursor instead of printing spaces); `seen` marks what was already acted on.
  const screen = () => (existsSync(tty) ? stripAnsi(readFileSync(tty, 'utf8')).replace(/\s+/g, '') : '');
  let seen = 0;
  const fresh = () => screen().slice(seen);
  const hasAsked = () => session().asked;
  const keys = async (list, ph) => { await sendKeys(list, { phase: ph, asked: hasAsked, send, sleep }); await sleep(1500); seen = seenAfterDismiss(seen, () => screen().length, hasAsked); };
  const answered = () => { const { file } = session(); return file ? trim(readJsonl(file), cwd) : null; };
  const deadline = Date.now() + 150_000;
  // Wait for the dialog (or, for the hook cases, the answer). Screens that can come first are dismissed: the folder-trust question (the scratch folder
  // is new) and the auto-mode tip, choosing "Yes, I trust this folder" and "Not now" (never "Don't show again": that would change the account's settings).
  // Those handlers run ONLY until the AskUserQuestion call is known (the scratch hook saw it, or the transcript holds it): after that no key can go to them, so
  // a stale trust/tip text can never press DOWN+ENTER into the dialog. The case's own keys go out only when the screen shows THIS dialog (its question's id and the
  // select/navigate footer) after that call, slowly enough for the TUI to redraw between them.
  while (Date.now() < deadline && !answered()) {
    const t = fresh();
    const asked = hasAsked();
    if (asked && /0123456789ab/.test(t) && /Entertoselect|tonavigate/.test(t)) {
      await sleep(2000);
      await keys(c.keys, 'case');
      break;
    }
    if (!asked && /Itrustthisfolder/.test(t)) await keys([DOWN, ENTER], 'dismiss');
    else if (!asked && /Teachautomode/.test(t)) await keys([DOWN, ENTER], 'dismiss');
    else await sleep(500);
  }
  const waitUntil = Date.now() + (c.keys.length > 0 || c.mode !== 'none' || c.expect === 'prefilled' ? HOLD_MS : 4_000);
  while (Date.now() < waitUntil && !answered()) await sleep(500);
  phase = 'exit';
  if (!answered()) { send(ESC); await sleep(3000); } // the declined case (and any dialog the keys missed)
  for (let k = 0; k < 20 && !exited; k++) { send(ESC); await sleep(500); send('/exit\r'); await sleep(1500); }
  closeSync(wfd); // ends `cat`, so the pipeline can finish
  closeSync(rfd);
  await sleep(1000);
  if (!exited) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } }
  return { sid, sent, inputs: readJsonl(inputsFile), transcript: session().file ?? `(no transcript: session ${sid})`, fixture: answered() };
}

async function main() {
  if (process.env.CLAUDECODE) {
    console.error('run this from your own terminal, not inside a Claude Code session (Claude Code will not start nested, and only the owner may unset CLAUDECODE)');
    process.exit(2);
  }
  const opt = parseArgs(process.argv.slice(2));
  const v = spawnSync(opt.claude, ['--version'], { encoding: 'utf8' });
  const build = /(\d+\.\d+\.\d+)/.exec(v.stdout ?? '')?.[1];
  if (!build) { console.error(`could not read the build from \`${opt.claude} --version\``); process.exit(2); }
  const out = opt.out ?? join(ROOT, 'test', 'fixtures', 'click', build);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'click-spike-')));
  writeFileSync(join(scratch, 'hook.mjs'), HOOK);
  const hook = { type: 'command', command: `node ${JSON.stringify(join(scratch, 'hook.mjs'))}` };
  const onAsk = [{ matcher: 'AskUserQuestion', hooks: [hook] }];
  writeFileSync(join(scratch, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: onAsk, PermissionRequest: onAsk, PostToolUse: onAsk } }));
  const { cases, unknown } = selectCases(opt.only);
  if (unknown.length > 0) { console.error(`unknown case(s) in --only: ${unknown.join(', ')} (cases: ${CASES.map((c) => c.name).join(', ')})`); process.exit(2); }
  console.log(`build ${build}: recording ${cases.length} case(s) into ${out} (scratch ${scratch})`);
  const startedAt = new Date().toISOString();
  const scriptSha256 = sha256(readFileSync(fileURLToPath(import.meta.url)));
  const runs = await Promise.all(cases.map((c) => runCase(c, { claude: opt.claude, scratch })));
  mkdirSync(out, { recursive: true });
  const results = cases.map((c, i) => {
    const { result, line } = caseResult(c, runs[i], { build, scratch });
    if (result.fixtureText !== undefined) writeFileSync(join(out, `${c.name}.jsonl`), result.fixtureText);
    console.log(line);
    return result;
  });
  const bad = results.filter((r) => !r.ok).length;
  if (!opt.keep && bad === 0) rmSync(scratch, { recursive: true, force: true });
  const fin = verdict({ build, ran: cases.length, total: CASES.length, bad });
  const record = runRecord({ build, startedAt, scriptSha256, exitCode: fin.code, results });
  if (record) writeFileSync(join(out, 'run.json'), `${JSON.stringify(record, null, 2)}\n`);
  console.log(fin.text);
  process.exit(fin.code);
}

// main() only when run as a script (not when a test imports trim / judge / CASES); both sides as real paths, so a symlinked checkout or temp folder and Windows paths compare equal
const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) await main();
