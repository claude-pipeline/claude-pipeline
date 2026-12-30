// Shared CLI plumbing so every subcommand behaves the same: one JSON object on stdout,
// human notes on stderr, and a small fixed set of exit codes the skills can branch on.
import { parseArgs } from 'node:util';

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2, UNAVAILABLE: 3 });

export class UsageError extends Error {}
// `extra`: fields a command wants in the exit-3 output besides the message (a notice that must not be lost when a read fails late: merge's holdRestored).
export class UnavailableError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.extra = extra;
  }
}

// An outbound text guard (lib/github.mjs) stopped a write: the scanner flagged the text, crashed, or is missing, the config is
// unreadable, or the write cannot be scanned at all (images). Never carries the scanned text. `extra`: machine-readable fields for the output.
export class OutboundScanBlocked extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'OutboundScanBlocked';
    this.extra = extra;
  }
}

// Parse argv for one command. `options` uses node:util parseArgs syntax; unknown flags are
// usage errors rather than silently ignored, because a typo'd safety flag must not pass.
export function parseCommandArgs(argv, options = {}, { allowPositionals = true } = {}) {
  try {
    return parseArgs({ args: argv, options, allowPositionals, strict: true });
  } catch (err) {
    throw new UsageError(err.message);
  }
}

export function requireOption(values, name) {
  const v = values[name];
  if (v === undefined || v === null || v === '') throw new UsageError(`missing --${name}`);
  return v;
}

export function intOption(values, name, { required = false, min = -Infinity, max = Infinity } = {}) {
  const raw = values[name];
  if (raw === undefined) {
    if (required) throw new UsageError(`missing --${name}`);
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be an integer in ${min}..${max}`);
  return n;
}

// What `pipeline <cmd> --help` prints. A usage is call forms (lines that start `pipeline `), each followed by its indented prose. A big command's whole text is
// tens of thousands of characters read back into a model's context, so by default only the call forms print, cut before their result part. `want`: 'full',
// or the command's first own argument (a subcommand prints its own forms whole). A usage with no call form is printed whole.
export function helpText(name, usage, want) {
  const lines = usage.split('\n');
  const forms = lines.flatMap((line, i) => (line.startsWith('pipeline ') ? [i] : []));
  if (want === 'full' || forms.length === 0) return usage;
  const named = forms.filter((i) => `${lines[i]} `.startsWith(`pipeline ${name} ${want} `));
  // (a flag every form carries, `--pr`, names no subcommand)
  if (named.length > 0 && !(want.startsWith('-') && named.length === forms.length)) {
    const part = (start) => {
      let end = start + 1;
      while (end < lines.length && /^\s/.test(lines[end])) end += 1;
      return lines.slice(start, end);
    };
    return named.flatMap(part).join('\n');
  }
  // (3+ spaces part a call form from its `-> result` or its note; a long form wraps onto indented lines that start `[`)
  const call = (start) => {
    let end = start + 1;
    while (end < lines.length && /^\s+\[/.test(lines[end])) end += 1;
    return lines.slice(start, end).map((line) => line.replace(/(\S)\s{3,}.*$/, '$1'));
  };
  return [...forms.flatMap(call), `full text: pipeline ${name} --help full (\`pipeline ${name} <subcommand> --help\` prints that part)`].join('\n');
}

// Commands return { exitCode, output }; output is serialised as the single stdout JSON object, indented unless the
// command asks for `compact: true` (one line, for a log that is appended to). `silent: true` prints nothing at all (a
// scheduled job's quiet run); only the exit code is returned.
export function emit({ exitCode = EXIT.OK, output = {}, compact = false, silent = false }, { stdout = process.stdout } = {}) {
  if (silent) return exitCode;
  stdout.write(JSON.stringify(output, null, compact ? 0 : 2) + '\n');
  return exitCode;
}

export function errorResult(err) {
  if (err instanceof UsageError) return { exitCode: EXIT.USAGE, output: { ok: false, error: 'usage', message: err.message } };
  if (err instanceof UnavailableError) return { exitCode: EXIT.UNAVAILABLE, output: { ...err.extra, ok: false, error: 'unavailable', message: err.message } };
  if (err instanceof OutboundScanBlocked) return { exitCode: EXIT.FAILED, output: { ...err.extra, ok: false, error: 'outbound-scan-blocked', message: err.message } };
  // A summary comment that does not fit (summary-comment.mjs#summaryBody): a clean refusal that names the size and the limit, not a crash.
  if (err?.code === 'record-unwritable') return { exitCode: EXIT.FAILED, output: { ok: false, error: 'record-unwritable', message: `${err.message}: shorten the text this command was given (--detail, --request-file, --tasks-file, --built) and run it again; the summary comment was not written` } };
  return { exitCode: EXIT.USAGE, output: { ok: false, error: 'internal', message: String(err?.stack || err) } };
}
