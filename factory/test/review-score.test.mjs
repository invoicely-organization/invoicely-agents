// The review's three levels, its score from 0 to 1 and the verdict that follows from them (Yoan, 01.12.2026).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { REVIEW_SCORE, countFindings, findingLevel, reviewScore, scoredVerdict, scoreText } from '../review-score.mjs';
import { findingLines, reviewDecision, reviewMarker } from '../lib.mjs';
import { reviewWarnings } from '../review-threads.mjs';
import { inlineComments, reviewBody } from '../../scripts/review-pr.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const REVIEW = [
  'Verdict: PASS',
  '',
  'Criteria',
  'Всички 9 критерия са изпълнени.',
  '',
  'Findings',
  '- critical apps/api/src/a.ts:12 - formatPeriod повтаря packages/domain/period/format.ts:8. Rule: дублиране. Fix: ползвай общата. Owner: implementer.',
  '- nit-now apps/web/src/shared/ui/button.tsx:4 - липсва фокус. Fix: добави ring.',
  '- nit apps/web/src/x.tsx:9 - името data не казва нищо.',
  '- nit apps/web/src/x.tsx:20 - грешен коментар.',
  '- suggestion apps/web/src/x.tsx:31 - може с map.',
  '- не е бележка: critical в средата на ред',
].join('\n');

test('the levels: critical, nit-now, nit, suggestion; "nit-now" is not read as "nit"', () => {
  assert.equal(findingLevel('- critical a.ts:1 - x'), 'critical');
  assert.equal(findingLevel('- nit-now a.ts:1 - x'), 'nitNow');
  assert.equal(findingLevel('- nit a.ts:1 - x'), 'nit');
  assert.equal(findingLevel('- suggestion a.ts:1 - x'), 'suggestion');
  assert.equal(findingLevel('- nitpick a.ts:1 - x'), null);
  assert.equal(findingLevel('Findings'), null);
  assert.deepEqual(countFindings(REVIEW), { critical: 1, nitNow: 1, nit: 2, suggestion: 1 });
});

test('the words of older reviews map to the new levels', () => {
  assert.equal(findingLevel('- blocking a.ts:1 - x'), 'critical');
  assert.equal(findingLevel('- warning a.ts:1 - x'), 'nit');
  assert.equal(findingLevel('- info a.ts:1 - x'), 'suggestion');
});

test('the score: a critical takes the most, a nit-now more than a nit, a suggestion nothing', () => {
  assert.equal(reviewScore({}), 1);
  assert.equal(reviewScore({ suggestion: 7 }), 1);
  assert.equal(reviewScore({ critical: 1 }), 0.5);
  assert.equal(reviewScore({ nitNow: 1 }), 0.9);
  assert.equal(reviewScore({ nit: 1 }), 0.95);
  assert.equal(reviewScore({ critical: 3 }), 0); // never under 0
  assert.ok(REVIEW_SCORE.critical > REVIEW_SCORE.nitNow && REVIEW_SCORE.nitNow > REVIEW_SCORE.nit && REVIEW_SCORE.nit > REVIEW_SCORE.suggestion);
  assert.equal(scoreText(0.85), '0,85');
});

test('four nits are too many: the PR goes back; three pass at the threshold', () => {
  assert.equal(reviewScore({ nit: 4 }), 0.8);
  assert.equal(scoredVerdict({ reviewerVerdict: 'PASS', text: '- nit a:1 - x\n'.repeat(4) }).verdict, 'FAIL');
  assert.equal(reviewScore({ nit: 3 }), 0.85);
  assert.equal(scoredVerdict({ reviewerVerdict: 'PASS', text: '- nit a:1 - x\n'.repeat(3) }).verdict, 'PASS');
  assert.equal(scoredVerdict({ reviewerVerdict: 'PASS', text: '- nit-now a:1 - x\n'.repeat(2) }).verdict, 'FAIL');
  assert.equal(scoredVerdict({ reviewerVerdict: 'PASS', text: '- nit-now a:1 - x\n- nit a:2 - y' }).verdict, 'PASS');
});

test('one critical finding fails the review whatever the reviewer wrote; a QUESTION stays only without one', () => {
  const failed = scoredVerdict({ reviewerVerdict: 'PASS', text: REVIEW });
  assert.equal(failed.verdict, 'FAIL');
  assert.equal(failed.score, 0.3);
  assert.equal(scoredVerdict({ reviewerVerdict: 'QUESTION', text: '- nit a:1 - x' }).verdict, 'QUESTION');
  assert.equal(scoredVerdict({ reviewerVerdict: 'QUESTION', text: '- critical a:1 - x' }).verdict, 'FAIL');
});

test('a wrong PASS is the expensive mistake: an unmet criterion or a FAIL without readable findings is critical', () => {
  const unmet = scoredVerdict({ reviewerVerdict: 'PASS', text: 'Criteria\nК3. Двоен клик дава една покана - не - apps/web/src/x.tsx:9\n\nFindings\n- nit a.ts:1 - x' });
  assert.equal(unmet.verdict, 'FAIL');
  assert.equal(unmet.counts.critical, 1);
  assert.equal(scoredVerdict({ reviewerVerdict: 'FAIL', text: 'Findings\nnone' }).verdict, 'FAIL');
  assert.equal(scoredVerdict({ reviewerVerdict: 'PASS', text: 'Criteria\nК3. Нещо - не може да се каже - няма как\n\nFindings\nnone' }).verdict, 'PASS');
  assert.equal(scoredVerdict({ reviewerVerdict: 'PASS', text: 'Criteria\nВсички 9 критерия са изпълнени.\n\nFindings\nnone' }).score, 1);
});

test('the review body shows the score and its marker carries the counts the runner reads', () => {
  const counts = countFindings(REVIEW);
  const body = reviewBody({ verdict: 'FAIL', text: REVIEW, costUsd: 0.4, sha: 'abc', score: 0.3, counts });
  assert.match(body.split('\n')[0], /Ревю: FAIL · оценка 0,30/);
  assert.deepEqual(reviewMarker(body), { verdict: 'FAIL', sha: 'abc', costUsd: 0.4, score: 0.3, critical: 1, nitNow: 1, nit: 2, suggestion: 1 });
  // a review that did not finish has no score, and its marker is the old one
  assert.deepEqual(reviewMarker(reviewBody({ verdict: 'LIMIT', text: 'x', costUsd: 0, sha: 'abc' })), { verdict: 'LIMIT', sha: 'abc', costUsd: 0 });
});

test('findings of every level become inline comments and lines of the summary; the nits are counted at PASS', () => {
  const lines = new Map([['apps/web/src/x.tsx', new Set([9, 20, 31])], ['apps/web/src/shared/ui/button.tsx', new Set([4])]]);
  const comments = inlineComments(REVIEW, lines);
  assert.deepEqual(comments.map((c) => c.body.split(':')[0]), ['**nit-now**', '**nit**', '**nit**', '**suggestion**']);
  assert.equal(findingLines(REVIEW).length, 5);
  assert.equal(reviewWarnings(REVIEW).length, 3); // nit-now and the two nits
});

// --- the runner: nits alone send a PR back once ---
const NOW = Date.parse('2026-12-01T12:00:00Z');
const view = { state: 'OPEN', headRefOid: 'h1', mergeable: 'MERGEABLE' };
const checks = [{ name: 'types, lint and tests', bucket: 'pass' }, { name: 'review / review', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/1/job/2' }];
const reviewOf = (text, said = 'PASS') => {
  const s = scoredVerdict({ reviewerVerdict: said, text });
  return { user: { login: 'github-actions[bot]' }, body: reviewBody({ verdict: s.verdict, text, costUsd: 0.2, sha: 'h1', score: s.score, counts: s.counts }) };
};
const task = { pushedSha: 'h1', reviewSince: new Date(NOW - 5 * 60000).toISOString() };
const decide = (over) => reviewDecision({ task, view, checks, reviews: [], now: NOW, ...over });
const FOUR_NITS = 'Verdict: PASS\n\nFindings\n' + '- nit a.ts:1 - x\n'.repeat(4);

test('a review with nits only goes back for a fix once, marked nitsOnly', () => {
  const d = decide({ reviews: [reviewOf(FOUR_NITS)] });
  assert.equal(d.action, 'fix');
  assert.equal(d.nitsOnly, true);
});

test('a second review with nits only is accepted: the PR merges with them written in it', () => {
  const d = decide({ task: { ...task, nitRounds: 1 }, reviews: [reviewOf(FOUR_NITS)] });
  assert.equal(d.action, 'merge');
  assert.equal(d.sha, 'h1');
});

test('a critical finding always goes back, however many rounds of nits there were', () => {
  const d = decide({ task: { ...task, nitRounds: 3 }, reviews: [reviewOf('Verdict: FAIL\n\nFindings\n- critical a.ts:1 - грешна клетка')] });
  assert.equal(d.action, 'fix');
  assert.equal(d.nitsOnly, false);
});

// --- the reviewer's instructions ---
test('the reviewer blocks for behaviour, security, weak tests, duplication, the project\'s patterns and good practice', () => {
  const text = read('agents/reviewer.md');
  for (const ground of [/wrong behaviour/, /security/, /a test that tests nothing/, /duplication/, /the project's patterns/, /good practice/]) assert.match(text, ground);
  assert.match(text, /Name the existing place/); // a duplicate is named with the place it repeats
  assert.match(text, /without the existing place, the rule or the named practice is a suggestion/);
  for (const word of ['critical', 'nit-now', 'nit', 'suggestion']) assert.match(text, new RegExp(`^- ${word}:`, 'm'));
});

test('the reviewer never blocks for the list of files, the text of a description or the name of a test', () => {
  const text = read('agents/reviewer.md');
  const rule = text.split('\n').find((l) => l.startsWith('- Never make these a critical finding'));
  assert.ok(rule, 'the rule is there');
  for (const part of [/which files the diff touches/, /the text of the PR description or of a summary/, /the name of a test/, /\.gitleaksignore/]) assert.match(rule, part);
  assert.match(text, /At most 12 findings/);
  assert.match(text, /Do not write a finding again in new words/);
});

test('no task is made from the nits left at PASS unless config.json asks for it', () => {
  assert.match(read('factory/factory.mjs'), /config\.debtTasks === true \? await createDebtIssue/);
});
