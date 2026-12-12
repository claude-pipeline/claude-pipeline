// The generated line summarySections writes last in the sections for a push made to a ready PR (ci-usage-pr.mjs finds the heads, this file words the line): `once|N times: <sha12 list>`.
// ONE formatter writes it (`P summary`), and the readers (the carry in `P summary`, the record-only write fallback in run-progress.mjs) take it back only from the END of the sections,
// and only when the formatter would write that very line again (so a reader cannot drift from the writer).
const READY_LEAD = 'Pushed to the ready PR without `pipeline redraft` first ';
const READY_TAIL = ' (a push to a ready PR starts the full CI suite).';
export const readyLine = (heads) => `${READY_LEAD}${heads.length === 1 ? 'once' : `${heads.length} times`}: ${heads.join(', ')}${READY_TAIL}`;
// the sha12 heads an earlier line names
export const headsOfLine = (line) => line.slice(line.indexOf(': ', READY_LEAD.length) + 2, line.length - READY_TAIL.length).split(', ');
export const carriedLine = (sections) => {
  const last = String(sections).trimEnd().split('\n').at(-1);
  if (!last.startsWith(READY_LEAD) || !last.endsWith(READY_TAIL)) return undefined;
  const heads = headsOfLine(last);
  return heads.every((h) => /^[0-9a-f]{12}$/.test(h)) && readyLine(heads) === last ? last : undefined;
};
