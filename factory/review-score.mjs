// The score of a review, from its findings (Yoan, 01.12.2026): the reviewer names what it found and how serious it
// is; the number and the verdict are computed here, so the same review always gives the same result.
//
// Three levels of a finding:
//   critical    stops the merge (one is enough)
//   nit         a small thing; "nit-now" is one to fix before the merge (shared code that the next task copies, or a
//               one-line fix), "nit" may wait. Nits stop the merge only when together they pull the score under the
//               threshold.
//   suggestion  an idea; never stops anything
//
// The weights are the first setting, not measured values: change them here after the first reviews.
export const REVIEW_SCORE = Object.freeze({ critical: 0.5, nitNow: 0.1, nit: 0.05, suggestion: 0, threshold: 0.85 });

// The words a finding line may start with. The old ones (reviews written before this change) map to the new levels.
const LEVEL = Object.freeze({
  critical: 'critical', blocking: 'critical',
  'nit-now': 'nitNow',
  nit: 'nit', warning: 'nit',
  suggestion: 'suggestion', info: 'suggestion',
});
// "- critical path/file.ts:12 - ..." (the longer word first, so "nit-now" is not read as "nit"). The one pattern of a
// finding line: the job, the runner and the summary all read findings through parseFinding.
const FINDING = /^\s*-\s+(critical|blocking|nit-now|nit|warning|suggestion|info)(?![\w-])\s*(?:\[([a-z-]+)\]\s*)?(.*)$/i;

// The six dimensions of a review (Yoan, 01.12.2026). Every finding names one, in square brackets after its level:
// "- critical [security] path/file.ts:12 - ...". The body of the review shows a score and the findings per dimension.
export const DIMENSIONS = Object.freeze(['correctness', 'security', 'scope', 'code-quality', 'test-quality', 'design']);
const DIMENSION_NAMES = Object.freeze({
  correctness: 'Вярност', security: 'Сигурност', scope: 'Обхват', 'code-quality': 'Качество на кода', 'test-quality': 'Качество на тестовете', design: 'Дизайн',
});
const WHERE = /^([^\s:]+):(\d+)\s+[-–]\s+(.+)$/;

// A finding line taken apart, or null when the line is not a finding: the word as written, its level by today's names
// ('critical', 'nitNow', 'nit', 'suggestion'), the file and line it points at (null without them) and its text.
export function parseFinding(line) {
  const match = FINDING.exec(line ?? '');
  if (!match) return null;
  const rest = match[3].trim();
  const where = WHERE.exec(rest);
  const dimension = match[2]?.toLowerCase() ?? null;
  return {
    word: match[1].toLowerCase(),
    level: LEVEL[match[1].toLowerCase()],
    // null for a finding without a dimension (a review written before them) or with a word that is not one
    dimension: DIMENSIONS.includes(dimension) ? dimension : null,
    path: where ? where[1] : null,
    line: where ? Number(where[2]) : null,
    text: where ? where[3].trim() : rest,
  };
}

// The three parts of a finding's text (Yoan, 01.12.2026: "short explanation, fix, evidence"): what is wrong, what has
// to change, and what proves it (the criterion, the rule, the existing place, a failing input). "Rule:" is the older
// word for the evidence. "Owner:" (who can fix it) is a part of its own, shown at the end of the comment.
export function findingParts(text) {
  const parts = { explanation: '', fix: '', evidence: '', owner: '' };
  const KEYS = { 'fix:': 'fix', 'evidence:': 'evidence', 'rule:': 'evidence', 'owner:': 'owner' };
  let key = 'explanation';
  for (const piece of String(text ?? '').split(/\s+(?=(?:Fix|Evidence|Rule|Owner):)/i)) {
    const label = /^(Fix|Evidence|Rule|Owner):\s*/i.exec(piece);
    if (label) key = KEYS[label[0].trim().toLowerCase()];
    const body = (label ? piece.slice(label[0].length) : piece).trim();
    parts[key] = parts[key] ? `${parts[key]} ${body}` : body;
  }
  return parts;
}

// The comment on the line of a finding: its level and dimension, then the three parts, each on a line of its own.
export function findingComment(found) {
  const { explanation, fix, evidence, owner } = findingParts(found.text);
  return [
    `**${found.word}${found.dimension ? ` · ${found.dimension}` : ''}**: ${explanation}`,
    ...(fix ? [`**Поправка:** ${fix}`] : []),
    ...(evidence ? [`**Доказателство:** ${evidence}`] : []),
    ...(owner ? [`За: ${owner.replace(/\.$/, '')}`] : []),
  ].join('\n\n');
}

// The level of a finding line, or null when the line is not a finding.
export const findingLevel = (line) => parseFinding(line)?.level ?? null;

// How many findings of each level the review's text has.
export function countFindings(text, dimension = undefined) {
  const counts = { critical: 0, nitNow: 0, nit: 0, suggestion: 0 };
  for (const line of (text ?? '').split('\n')) {
    const found = parseFinding(line);
    // With a dimension given, only its findings; null asks for the findings that name none.
    if (found && (dimension === undefined || found.dimension === dimension)) counts[found.level] += 1;
  }
  return counts;
}

// 1 is a clean review; every finding takes its weight away; never under 0. Two decimals.
export function reviewScore(counts, weights = REVIEW_SCORE) {
  const c = { critical: 0, nitNow: 0, nit: 0, suggestion: 0, ...counts };
  const raw = 1 - c.critical * weights.critical - c.nitNow * weights.nitNow - c.nit * weights.nit - c.suggestion * weights.suggestion;
  return Math.round(Math.max(0, raw) * 100) / 100;
}

// The verdict the job writes: the reviewer's QUESTION stays when nothing is critical; otherwise PASS needs no critical
// finding and a score at or over the threshold. Nits alone send a PR back once: with nitsSentBack (an earlier review
// of this PR already failed for nits only) the nits left are accepted and stay written in the PR.
export function scoredVerdict({ reviewerVerdict, text, weights = REVIEW_SCORE, nitsSentBack = false }) {
  const counts = countFindings(text);
  // A wrong PASS is merged into main, so two cases count as one critical finding even when no finding line says so:
  // a criterion marked "не", and a reviewer that wrote FAIL without a single finding the job could read.
  const found = counts.critical + counts.nitNow + counts.nit + counts.suggestion;
  if (counts.critical === 0 && (unmetCriteria(text) > 0 || (reviewerVerdict === 'FAIL' && found === 0))) counts.critical = 1;
  const score = reviewScore(counts, weights);
  if (reviewerVerdict === 'QUESTION' && counts.critical === 0) return { verdict: 'QUESTION', score, counts };
  const pass = counts.critical === 0 && (score >= weights.threshold || nitsSentBack);
  return { verdict: pass ? 'PASS' : 'FAIL', score, counts, nitsAccepted: pass && score < weights.threshold };
}

// The criteria the reviewer marked "не": "К3. <criterion> - не - <where>".
export function unmetCriteria(text) {
  return (text ?? '').split('\n').filter((line) => /^\s*К\d+\..*\s-\s+не\s+-\s/.test(line)).length;
}

// The findings and the score of each dimension: 1 with no finding, less by the same weights as the whole review. A
// finding without a dimension is counted in the review's score but in no row.
export function dimensionScores(text, weights = REVIEW_SCORE) {
  return DIMENSIONS.map((dimension) => {
    const counts = countFindings(text, dimension);
    return { dimension, counts, score: reviewScore(counts, weights) };
  });
}

// The table the review's body shows under its head line, in Bulgarian.
export function dimensionTable(text, weights = REVIEW_SCORE) {
  const words = (c) => [[c.critical, 'critical'], [c.nitNow, 'nit-now'], [c.nit, 'nit'], [c.suggestion, 'suggestion']]
    .filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(', ') || 'няма';
  const row = (name, counts) => `| ${name} | ${scoreText(reviewScore(counts, weights))} | ${words(counts)} |`;
  // What the six rows do not show still counts in the score above them, so it gets a row of its own: findings that
  // name no dimension, and the critical the job adds for a criterion marked "не".
  const outside = countFindings(text, null);
  if (unmetCriteria(text) > 0 && countFindings(text).critical === 0) outside.critical += 1;
  const hasOutside = outside.critical + outside.nitNow + outside.nit + outside.suggestion > 0;
  return [
    '| Измерение | Оценка | Бележки |', '| --- | --- | --- |',
    ...dimensionScores(text, weights).map((r) => row(`${DIMENSION_NAMES[r.dimension]} (${r.dimension})`, r.counts)),
    ...(hasOutside ? [row('Без измерение', outside)] : []),
  ].join('\n');
}

// "0,92" for texts in Bulgarian.
export const scoreText = (score) => Number(score).toFixed(2).replace('.', ',');
