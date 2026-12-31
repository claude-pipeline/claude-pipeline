// Summarises the guard deny log (<home>/.claude/pipeline-state/guard-log.jsonl, written by the two guard hooks through
// hooks/lib/deny-log.mjs): denies per day and per reason code over the last N days, so a false-block rate can be read
// without scraping transcripts. Read-only; a missing file is an empty summary, unreadable lines are counted in `skipped`, lines whose session id is missing or not a UUID in `nonUuid` (`nonUuid`, like `total`, counts only lines inside the --days window; `skipped` counts the whole file), neither fatal.
import { readFileSync } from 'node:fs';
import { EXIT, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { guardLogFile, isSessionId } from '../hooks/lib/deny-log.mjs';

export const meta = {
  summary: 'count guard denies per day and reason code from the deny log',
  usage: 'pipeline guard-log [--days N] [--file PATH]   -> {ok, file, days:{YYYY-MM-DD:{total,byCode}}, total, perDay, byRule, byCmd, byRepo, subagent, skipped, nonUuid}; default 7 days',
};

const TOP = 15;

const round1 = (n) => Math.round(n * 10) / 10;

// The TOP largest counts (ties by name), the others summed as `/rest` (no folder, command or rule name starts with `/`).
function top(counts) {
  const all = [...counts].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1));
  const out = Object.fromEntries(all.slice(0, TOP));
  const rest = all.slice(TOP).reduce((sum, [, n]) => sum + n, 0);
  if (rest) out['/rest'] = rest;
  return out;
}

export function summarize(text, { days = 7, now = Date.now() } = {}) {
  const cutoff = now - days * 86400000;
  const byDay = {};
  let total = 0;
  let skipped = 0;
  let nonUuid = 0;
  let subagent = 0;
  const fields = { byRule: 'rule', byCmd: 'cmd', byRepo: 'repo' };
  const counts = Object.fromEntries(Object.keys(fields).map((k) => [k, new Map()])); // (a Map: a repo folder may be named like an Object property)
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let entry;
    try { entry = JSON.parse(line); } catch { skipped += 1; continue; }
    const at = typeof entry?.ts === 'string' ? Date.parse(entry.ts) : NaN;
    if (entry === null || typeof entry !== 'object' || Number.isNaN(at)) { skipped += 1; continue; }
    if (at < cutoff) continue;
    // A real session id is a UUID. Lines with a missing or non-UUID session id (for example "s" or "probe", left by test runs before such lines stopped being written) are
    // left out of the counts and counted in `nonUuid`, apart from the unreadable lines in `skipped`.
    if (!isSessionId(entry.session)) { nonUuid += 1; continue; }
    for (const [key, field] of Object.entries(fields)) {
      let name = typeof entry[field] === 'string' && entry[field] !== '' ? entry[field] : 'unknown';
      // A rule is a line number, which moves between installed versions: one version's rows never join another's.
      if (field === 'rule' && name !== 'unknown' && typeof entry.v === 'string' && entry.v !== '') name = `${name}@${entry.v.slice(0, 7)}`;
      counts[key].set(name, (counts[key].get(name) ?? 0) + 1);
    }
    if (entry.sub === true) subagent += 1;
    const day = new Date(at).toISOString().slice(0, 10);
    const code = typeof entry.reason_code === 'string' && entry.reason_code !== '' ? entry.reason_code : 'other';
    const bucket = (byDay[day] ??= { total: 0, byCode: {} });
    bucket.total += 1;
    bucket.byCode[code] = (bucket.byCode[code] ?? 0) + 1;
    total += 1;
  }
  const dayNames = Object.keys(byDay).sort();
  const sorted = Object.fromEntries(dayNames.map((d) => [d, byDay[d]]));
  const by = Object.fromEntries(Object.entries(counts).map(([k, m]) => [k, top(m)]));
  return { days: sorted, total, perDay: dayNames.length === 0 ? 0 : round1(total / dayNames.length), ...by, subagent, skipped, nonUuid };
}

export async function run(argv, ctx = {}) {
  const { values } = parseCommandArgs(argv, { days: { type: 'string' }, file: { type: 'string' } }, { allowPositionals: false });
  const days = intOption(values, 'days', { min: 1, max: 3650 }) ?? 7;
  const file = values.file ?? guardLogFile();
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { /* no log yet: zero totals */ }
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now();
  return { exitCode: EXIT.OK, output: { ok: true, file, ...summarize(text, { days, now }) } };
}
