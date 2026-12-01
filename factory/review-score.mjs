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
const FINDING = /^\s*-\s+(critical|blocking|nit-now|nit|warning|suggestion|info)(?![\w-])\s*(.*)$/i;
const WHERE = /^([^\s:]+):(\d+)\s+[-–]\s+(.+)$/;

// A finding line taken apart, or null when the line is not a finding: the word as written, its level by today's names
// ('critical', 'nitNow', 'nit', 'suggestion'), the file and line it points at (null without them) and its text.
export function parseFinding(line) {
  const match = FINDING.exec(line ?? '');
  if (!match) return null;
  const rest = match[2].trim();
  const where = WHERE.exec(rest);
  return {
    word: match[1].toLowerCase(),
    level: LEVEL[match[1].toLowerCase()],
    path: where ? where[1] : null,
    line: where ? Number(where[2]) : null,
    text: where ? where[3].trim() : rest,
  };
}

// The level of a finding line, or null when the line is not a finding.
export const findingLevel = (line) => parseFinding(line)?.level ?? null;

// How many findings of each level the review's text has.
export function countFindings(text) {
  const counts = { critical: 0, nitNow: 0, nit: 0, suggestion: 0 };
  for (const line of (text ?? '').split('\n')) {
    const level = findingLevel(line);
    if (level) counts[level] += 1;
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

// "0,92" for texts in Bulgarian.
export const scoreText = (score) => Number(score).toFixed(2).replace('.', ',');
