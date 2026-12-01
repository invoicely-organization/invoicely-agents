// The failed lines of a red CI check, for the implementer's fix round (INV-101). Pure, except ciLog, which calls the
// gh it is given.

import { isReviewCheck } from './lib.mjs';

export const MAX_CHARS = 4000;
const TAP_AFTER = 14;
const UNREADABLE = 'Логът на CI не можа да се прочете.';

// `gh run view --log-failed` starts every line with "job<TAB>step<TAB>time ".
const PREFIX = /^[^\t\n]*\t[^\t\n]*\t\d{4}-\d\d-\d\dT[\d:.]+Z ?/;

function ranges(count, hits, before, after) {
  const keep = new Set();
  for (const i of hits) for (let j = Math.max(0, i - before); j <= Math.min(count - 1, i + after); j++) keep.add(j);
  return [...keep].sort((a, b) => a - b);
}

// TAP from node --test: every "not ok N - …" with the 14 lines after it. Any other log: every line with "error",
// one line before and two after. Separate blocks are apart by an empty line.
export function failedLines(logText) {
  const lines = String(logText ?? '').split(/\r?\n/).map((l) => l.replace(PREFIX, ''));
  const indexes = (re) => lines.flatMap((l, i) => (re.test(l) ? [i] : []));
  const notOk = indexes(/^\s*not ok \d+/);
  const kept = notOk.length ? ranges(lines.length, notOk, 0, TAP_AFTER) : ranges(lines.length, indexes(/error/i), 1, 2);
  const out = [];
  kept.forEach((i, k) => {
    if (k > 0 && i !== kept[k - 1] + 1) out.push('');
    out.push(lines[i]);
  });
  return out.join('\n');
}

// Values that look like secrets become "[скрито]".
export function redact(text) {
  return String(text ?? '')
    .replace(/\b(postgres(?:ql)?:\/\/)[^\s/@'"]+@/gi, '$1[скрито]@')
    .replace(/\bsb_secret_[A-Za-z0-9_-]+/g, '[скрито]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[скрито]');
}

// The run number from a check's link (".../runs/<номер>/job/...").
export function runOf(link) {
  return String(link ?? '').match(/\/runs\/(\d+)(?:\/|$)/)?.[1] ?? null;
}

// At most 4000 characters, cut at a line break; the cut text ends with how many lines were left out.
export function truncate(text, run) {
  const s = String(text ?? '');
  if (s.length <= MAX_CHARS) return s;
  const nl = s.lastIndexOf('\n', MAX_CHARS);
  const cut = nl > 0 ? nl : MAX_CHARS;
  const rest = s.slice(nl > 0 ? cut + 1 : cut);
  return `${s.slice(0, cut)}\n… още ${rest.split('\n').length} реда; виж run ${run}`;
}

// The CI log for the fix round: per failed check (the review left out), its name, its run and its failed lines.
// Checks of one run share its log, so gh is called once per run. A log gh cannot give does not stop the round.
export async function ciLog({ checks, gh }) {
  const failed = (checks ?? []).filter((c) => !isReviewCheck(c.name) && (c.bucket === 'fail' || c.bucket === 'cancel'));
  const byRun = new Map();
  for (const c of failed) {
    const run = runOf(c.link);
    const key = run ?? `no-run:${c.name}`;
    if (!byRun.has(key)) byRun.set(key, { run, names: [] });
    byRun.get(key).names.push(c.name);
  }
  const parts = [];
  for (const { run, names } of byRun.values()) {
    const head = `CI check ${names.map((n) => `"${n}"`).join(', ')}${run ? `, run ${run}` : ''}:`;
    let body = UNREADABLE;
    if (run) {
      try {
        const lines = failedLines(await gh(['run', 'view', run, '--log-failed']));
        body = lines.trim() ? truncate(redact(lines), run) : `No "not ok" or "error" line in the failed steps' log; see run ${run}.`;
      } catch {
        // network, an expired run: the round goes on without the log (К5)
      }
    }
    parts.push(`${head}\n${body}`);
  }
  return parts.join('\n\n');
}
