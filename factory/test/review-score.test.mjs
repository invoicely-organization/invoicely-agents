// The review's three levels, its score from 0 to 1 and the verdict that follows from them (Yoan, 01.12.2026).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DIMENSIONS, REVIEW_SCORE, countFindings, dimensionScores, dimensionTable, findingComment, findingLevel, findingParts, parseFinding, reviewScore, scoredVerdict, scoreText } from '../review-score.mjs';
import { findingLines, nitsWereSentBack, reviewDecision, reviewMarker, wantsDebtTask } from '../lib.mjs';
import { reviewWarnings } from '../review-threads.mjs';
import { inlineComments, reviewBody, reviewerArgs } from '../../scripts/review-pr.mjs';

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

// --- nits alone send a PR back once; the review job decides it, so its check and the merge agree ---
const NOW = Date.parse('2026-12-01T12:00:00Z');
const view = { state: 'OPEN', headRefOid: 'h2', mergeable: 'MERGEABLE' };
const checksWith = (review) => [{ name: 'types, lint and tests', bucket: 'pass' }, { name: 'review / review', bucket: review, link: 'https://github.com/o/r/actions/runs/1/job/2' }];
const reviewOf = (text, { said = 'PASS', sha = 'h2', earlier = [], login = 'github-actions[bot]' } = {}) => {
  const s = scoredVerdict({ reviewerVerdict: said, text, nitsSentBack: nitsWereSentBack(earlier, sha) });
  return { user: { login }, body: reviewBody({ verdict: s.verdict, text, costUsd: 0.2, sha, score: s.score, counts: s.counts, nitsAccepted: s.nitsAccepted }) };
};
const task = { pushedSha: 'h2', reviewSince: new Date(NOW - 5 * 60000).toISOString() };
const decide = (reviews, review = 'fail') => reviewDecision({ task, view, checks: checksWith(review), reviews, now: NOW });
const FOUR_NITS = 'Verdict: PASS\n\nFindings\n' + '- nit a.ts:1 - x\n'.repeat(4);

test('a first review with nits only fails and the runner sends the PR back', () => {
  const first = reviewOf(FOUR_NITS);
  assert.equal(reviewMarker(first.body).verdict, 'FAIL');
  assert.equal(decide([first]).action, 'fix');
});

test('the next review with nits only passes with them, says so in its head line, and the runner merges', () => {
  const first = reviewOf(FOUR_NITS, { sha: 'h1' });
  const second = reviewOf(FOUR_NITS, { earlier: [first] });
  assert.deepEqual({ verdict: reviewMarker(second.body).verdict, score: reviewMarker(second.body).score }, { verdict: 'PASS', score: 0.8 });
  assert.match(second.body.split('\n')[0], /Ревю: PASS · оценка 0,80 \(дребните бележки са приети след един кръг поправки\)/);
  const d = decide([first, second], 'pass');
  assert.equal(d.action, 'merge');
  assert.equal(d.sha, 'h2');
});

test('what counts as "sent back for nits": the job\'s own earlier review of another commit, failed without a critical', () => {
  const nits = reviewOf(FOUR_NITS, { sha: 'h1' });
  assert.equal(nitsWereSentBack([nits], 'h2'), true);
  assert.equal(nitsWereSentBack([nits], 'h1'), false); // a rerun of the same commit is not a second round
  assert.equal(nitsWereSentBack([reviewOf(FOUR_NITS, { sha: 'h1', login: 'someone' })], 'h2'), false);
  assert.equal(nitsWereSentBack([reviewOf('Findings\n- critical a.ts:1 - x', { sha: 'h1' })], 'h2'), false);
  assert.equal(nitsWereSentBack([reviewOf('Findings\nnone', { sha: 'h1' })], 'h2'), false); // a PASS
  // a review written before the score existed has no counts: it is not read as "nits only"
  assert.equal(nitsWereSentBack([{ user: { login: 'github-actions[bot]' }, body: '<!-- invoicely-review verdict=FAIL sha=h1 cost=0.1 -->' }], 'h2'), false);
});

test('a critical finding always goes back, however many rounds of nits there were', () => {
  const first = reviewOf(FOUR_NITS, { sha: 'h1' });
  const second = reviewOf('Verdict: PASS\n\nFindings\n- critical a.ts:1 - грешна клетка\n- nit a.ts:2 - y', { earlier: [first] });
  assert.equal(reviewMarker(second.body).verdict, 'FAIL');
  assert.equal(decide([first, second]).action, 'fix');
});

test('a finding line is taken apart in one place: word, level, file, line and text', () => {
  assert.deepEqual(parseFinding('- nit-now apps/web/src/x.tsx:9 – липсва фокус. Fix: добави ring.'), { word: 'nit-now', level: 'nitNow', dimension: null, path: 'apps/web/src/x.tsx', line: 9, text: 'липсва фокус. Fix: добави ring.' });
  assert.deepEqual(parseFinding('- warning общо за PR-а'), { word: 'warning', level: 'nit', dimension: null, path: null, line: null, text: 'общо за PR-а' });
  assert.equal(parseFinding('- nitpick a.ts:1 - x'), null);
  // "nit-now" as an inline comment is not cut to "nit" with "-now ..." left as the file
  assert.deepEqual(inlineComments('- nit-now a.ts:4 - x', new Map([['a.ts', new Set([4])]])), [{ path: 'a.ts', line: 4, side: 'RIGHT', body: '**nit-now**: x' }]);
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

test('the nits left at PASS become a task "Дълг от ревюто" only when config.json says debtTasks: true', () => {
  assert.equal(wantsDebtTask({ debtTasks: true }), true);
  assert.equal(wantsDebtTask({ debtTasks: false }), false);
  assert.equal(wantsDebtTask({}), false);
  assert.equal(wantsDebtTask(undefined), false);
  assert.equal(wantsDebtTask({ debtTasks: 'true' }), false); // only the boolean turns it on
});

test('the reviewer gets its prompt through stdin: no argument grows with the PR description', () => {
  const args = reviewerArgs({ agents: '/a', checkout: '/c', budget: '3' });
  assert.equal(args[0], '-p');
  assert.equal(args[1], '--plugin-dir'); // nothing between -p and the next flag: the prompt is not an argument
  assert.ok(args.every((a) => a.length < 200));
});

// --- the six dimensions ---
const DIM_REVIEW = [
  'Findings',
  '- critical [security] apps/api/src/a.ts:12 - една кантора чете данните на друга. Rule: RLS.',
  '- nit-now [design] apps/web/src/x.tsx:4 - бутонът не е от shared/ui.',
  '- nit [design] apps/web/src/x.tsx:9 - две основни действия на един екран.',
  '- nit [code-quality] apps/web/src/x.tsx:20 - името data не казва нищо.',
  '- suggestion [made-up] apps/web/src/x.tsx:31 - може с map.',
  '- nit apps/web/src/x.tsx:40 - бележка без измерение.',
].join('\n');

test('the six dimensions are correctness, security, scope, code-quality, test-quality and design', () => {
  assert.deepEqual([...DIMENSIONS], ['correctness', 'security', 'scope', 'code-quality', 'test-quality', 'design']);
});

test('a finding names its dimension in square brackets; the level, the place and the text are read as before', () => {
  assert.deepEqual(parseFinding('- nit-now [design] apps/web/src/x.tsx:4 - бутонът не е от shared/ui.'),
    { word: 'nit-now', level: 'nitNow', dimension: 'design', path: 'apps/web/src/x.tsx', line: 4, text: 'бутонът не е от shared/ui.' });
  assert.equal(parseFinding('- nit a.ts:1 - x').dimension, null); // a review written before the dimensions
  assert.equal(parseFinding('- nit [made-up] a.ts:1 - x').dimension, null);
  assert.equal(parseFinding('- nit [made-up] a.ts:1 - x').path, 'a.ts');
  // the dimension changes neither the counts nor the score of the review
  assert.deepEqual(countFindings(DIM_REVIEW), { critical: 1, nitNow: 1, nit: 3, suggestion: 1 });
  assert.deepEqual(inlineComments('- critical [security] a.ts:4 - x', new Map([['a.ts', new Set([4])]])), [{ path: 'a.ts', line: 4, side: 'RIGHT', body: '**critical · security**: x' }]);
});

test('each dimension has its own score: 1 without findings, less by the weights of its own findings', () => {
  const by = Object.fromEntries(dimensionScores(DIM_REVIEW).map((r) => [r.dimension, r]));
  assert.equal(by.correctness.score, 1);
  assert.equal(by.security.score, 0.5);
  assert.equal(by.design.score, 0.85); // one nit-now and one nit
  assert.equal(by['code-quality'].score, 0.95);
  assert.deepEqual(by.design.counts, { critical: 0, nitNow: 1, nit: 1, suggestion: 0 });
});

test('the review body shows the six dimensions with score and findings under its head line', () => {
  const s = scoredVerdict({ reviewerVerdict: 'FAIL', text: DIM_REVIEW });
  const body = reviewBody({ verdict: s.verdict, text: DIM_REVIEW, costUsd: 0.4, sha: 'abc', score: s.score, counts: s.counts });
  const lines = body.split('\n');
  assert.match(lines[0], /^## Ревю: FAIL · оценка/);
  assert.equal(lines[2], '| Измерение | Оценка | Бележки |');
  assert.ok(body.includes('| Сигурност (security) | 0,50 | 1 critical |'));
  assert.ok(body.includes('| Дизайн (design) | 0,85 | 1 nit-now, 1 nit |'));
  assert.ok(body.includes('| Обхват (scope) | 1,00 | няма |'));
  assert.equal(dimensionTable('Findings\nnone').split('\n').length, 8); // head, rule and the six rows
  // what is in no dimension still shows: a finding without one, and the critical for a criterion marked "не"
  assert.ok(body.includes('| Без измерение | 0,95 | 1 nit, 1 suggestion |'));
  const unmet = 'Criteria\nК3. Нещо - не - a.ts:1\n\nFindings\nnone';
  assert.ok(dimensionTable(unmet, { counts: scoredVerdict({ reviewerVerdict: 'PASS', text: unmet }).counts }).includes('| Без измерение | 0,50 | 1 critical |'));
  assert.deepEqual(countFindings(DIM_REVIEW, 'design'), { critical: 0, nitNow: 1, nit: 1, suggestion: 0 });
  // a review that did not finish has no table
  assert.ok(!reviewBody({ verdict: 'LIMIT', text: 'x', costUsd: 0, sha: 'abc' }).includes('Измерение'));
});

test('the reviewer is told the six dimensions, that every finding names one, and that scope is never the list of files', () => {
  const text = read('agents/reviewer.md');
  for (const d of DIMENSIONS) assert.match(text, new RegExp(`^- ${d}:`, 'm'));
  assert.match(text, /- <level> \[<dimension>\] <path>:<line> - /);
  assert.match(text.split('\n').find((l) => l.startsWith('- scope:')), /Never the list of files the diff touches/);
});

test('the comment on a line is short and has three parts: the explanation, the fix and the evidence', () => {
  const line = '- critical [security] apps/api/src/a.ts:12 - една кантора чете фирмите на друга. Fix: добави проверка по workspace_id. Evidence: К4; заявката на ред 12 няма филтър. Owner: implementer.';
  const found = parseFinding(line);
  assert.deepEqual(findingParts(found.text), { explanation: 'една кантора чете фирмите на друга.', fix: 'добави проверка по workspace_id.', evidence: 'К4; заявката на ред 12 няма филтър.', owner: 'implementer.' });
  assert.equal(findingComment(found), '**critical · security**: една кантора чете фирмите на друга.\n\n**Поправка:** добави проверка по workspace_id.\n\n**Доказателство:** К4; заявката на ред 12 няма филтър.\n\nЗа: implementer');
  // "Rule:" of older reviews is read as the evidence, in whatever order the parts come
  assert.deepEqual(findingParts('повтаря formatPeriod. Rule: packages/domain/period/format.ts:8. Fix: ползвай общата.'), { explanation: 'повтаря formatPeriod.', fix: 'ползвай общата.', evidence: 'packages/domain/period/format.ts:8.', owner: '' });
  // a finding with the explanation alone is a comment of one line
  assert.equal(findingComment(parseFinding('- nit a.ts:1 - името data не казва нищо.')), '**nit**: името data не казва нищо.');
});

test('the reviewer is told to write the explanation, the fix and the evidence, each one short sentence', () => {
  const text = read('agents/reviewer.md');
  assert.match(text, /- <level> \[<dimension>\] <path>:<line> - <[^>]+>\. Fix: <[^>]+>\. Evidence: </);
  assert.match(text, /A finding without evidence is a suggestion/);
});
