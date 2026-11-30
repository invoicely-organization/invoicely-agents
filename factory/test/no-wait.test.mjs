import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lib from '../lib.mjs';
import * as documents from '../documents.mjs';
import { planFromReady } from '../linear-sync.mjs';

// INV-96: the runner does not wait for Yoan, and writes only a short note with a link to GitHub in Linear.
//
// Contract (the task names the code to change but no new functions, so test-author sets it; all are pure):
// factory/documents.mjs
//   SOURCE_DOCUMENTS: Array<{ title, slugId }>  the seven Linear documents an agent decides from (Agent notes: one
//     constant). factory.mjs reads them with linearDocument(linear, slugId).
//   selfDecideMessage(docs) -> string  the message a question goes back with (К1): names the sources (the task's
//     documents, Discovery 1–5, the two documents with Константин's answers, lex.bg, nra.bg), carries
//     documentsBlock(docs) and tells the agent to write its decision and the source in the summary ("резюме").
//     docs: the task's documents and the source documents, as linearDocument gives them ({ title, url, content }).
// factory/lib.mjs
//   blockLine(report) -> { question, checked } | null  the agent's line "БЛОК: <въпросът>; проверих: <източниците>"
//     (the last one), null when there is none or either part is empty.
//   questionStep({ report, asked = 0, mention = '', sources = '' }) -> what the runner does when an agent ends with a
//     question (it replaces the INV-95 contract):
//       { action: 'ask', body }        the report has a БЛОК line: the Linear comment for Yoan (К2);
//       { action: 'self', message }    no БЛОК line and asked < 2: the same session goes on with `sources`
//                                      (selfDecideMessage(docs)) in its message (К1);
//       { action: 'propose', message } no БЛОК line and asked >= 2: the session goes on with its own ПРЕДЛАГАМ and an
//                                      instruction to write it in the summary (К3).
//     asked: how many questions in this task (any agent) the runner already sent back without Yoan.
//   blockBody({ mention, question, propose, noAnswer, checked, pr }) -> the Linear comment askYoan writes for every
//     kind: the mention first, at most 5 non-empty lines, at most 800 characters, the PR link when there is one.
//   linearText(body) -> string of at most 800 characters; factory.mjs comment() passes every body through it (К11).
//   roundStep({ round, pr, mention, review, failed }) -> { action: 'fix', message } | { action: 'ask', body }
//     round: the fix round about to start, as factory.mjs counts it today ((task.round ?? 0) + 1). Rounds 1 to 5 are
//     fixes (fixMessage with maxRounds 5); from round 6 the task goes to Yoan as a БЛОК with the PR link (К5).
//   reviewQuestionStep({ prBody, message }) -> { prBody, set }  the PR description with the К1 message added under the
//     old one, and set: { needsReviewRerun: true } so the review runs again (К4).
//   budgetStep({ budgetUsd, initialUsd }) -> { action: 'raise', budgetUsd } | { action: 'ask' }
//     budgetUsd: the cap the task just went over; the new cap never goes above 3 x initialUsd (К7).
//   reviewStuckStep({ reruns }) -> { action: 'rerun' } | { action: 'ask' }  reruns: the reruns already made after the
//     review got stuck (К8).
//   mergedStep({ ui }) -> { state, addLabels }  the Linear state and labels after the merge (К9).
//   summaryBody({ pr, report, reviews, cost, minutes })  (existing) the merge comment in the К10 form.
//   prReportBody({ issue, report }) -> the PR comment with the agent's whole report, written before the merge (К10).

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY_SRC = read('factory/factory.mjs');

// A namespace import, so that a missing export fails each test that needs it, not the whole file.
const need = (mod, file, name) => { assert.equal(typeof mod[name], 'function', `${file} exports ${name} (INV-96)`); return mod[name]; };
const L = (name) => (...a) => need(lib, 'factory/lib.mjs', name)(...a);
const D = (name) => (...a) => need(documents, 'factory/documents.mjs', name)(...a);
const blockLine = L('blockLine');
const questionStep = L('questionStep');
const blockBody = L('blockBody');
const linearText = L('linearText');
const roundStep = L('roundStep');
const reviewQuestionStep = L('reviewQuestionStep');
const budgetStep = L('budgetStep');
const reviewStuckStep = L('reviewStuckStep');
const mergedStep = L('mergedStep');
const summaryBody = L('summaryBody');
const prReportBody = L('prReportBody');
const reviewDecision = L('reviewDecision');
const selfDecideMessage = D('selfDecideMessage');
const documentsBlock = D('documentsBlock');

const MENTION = '[@yoan](https://linear.app/invoicely-project/profiles/yoan)';
const PR = 'https://github.com/invoicely-organization/invoicely/pull/118';

// The documents, as linearDocument gives them. Contents are short quotes of the real documents in the task.
const TASK_DOC = { id: 'c7a2d3e4-5f60-4b7c-9d8e-0f1a2b3c4d5e', title: 'ADR-007: Парите в евроценти',
  url: 'https://linear.app/invoicely-project/document/adr-007-parite-v-evrocenti-0f9e8d7c6b5a',
  content: 'Сумите са цели числа в евроцентове: 12550 е 125,50 EUR. Лева няма.' };
const DISCOVERY_2 = { id: 'e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b', title: 'Discovery 2: Счетоводни правила и данни',
  url: 'https://linear.app/invoicely-project/document/discovery-2-schetovodni-pravila-i-danni-d07b8efcf7a5',
  content: 'Услуги на клиент извън ЕС са кл. 18 (потвърдено от Константин, ред П4б, и от становище на НАП).' };
const KONSTANTIN_18 = { id: 'f2a3b4c5-d6e7-4f8a-9b0c-1d2e3f4a5b6c', title: 'Константин: отговорите от 18.11.2026',
  url: 'https://linear.app/invoicely-project/document/konstantin-otgovorite-ot-18112026-da41bab3b199',
  content: 'Протоколи по чл. 117: да, отделна поредица от фактурите.' };
const DOCS = [TASK_DOC, DISCOVERY_2, KONSTANTIN_18];

// A question without БЛОК (the INV-95 example) and one with it (a real open question from "Въпросите към Константин").
const QUESTION = 'Да добавя ли празен ChartModule, защото К1 го иска, а днес го няма?';
const PROPOSE = 'Да, празен, без логика.';
const NO_ANSWER = 'Задачата стои.';
const QUESTION_REPORT = [
  'Wrote packages/domain/src/chart/chart.test.ts with 4 tests; К1 needs a ChartModule export that does not exist.',
  `ВЪПРОС: ${QUESTION}`, `ПРЕДЛАГАМ: ${PROPOSE}`, `БЕЗ ОТГОВОР: ${NO_ANSWER}`,
].join('\n');
const BLOCK_QUESTION = 'Протоколът по чл. 117 за ВОП влиза ли в дневника с код 09 или фактурата на доставчика с код 01?';
const BLOCK_PROPOSE = 'Протоколът с код 09, по ППЗДДС чл. 81, ал. 5.';
const BLOCK_NO_ANSWER = 'Задачата стои, другите в M1 продължават.';
const CHECKED = 'Discovery 2, Константин 18.11 и 25.11.2026, lex.bg ППЗДДС чл. 81, nra.bg';
const blockReport = (prefix = 'Wrote packages/domain/src/vat/protocol117.test.ts with 6 tests.') => [
  prefix,
  `ВЪПРОС: ${BLOCK_QUESTION}`, `ПРЕДЛАГАМ: ${BLOCK_PROPOSE}`, `БЕЗ ОТГОВОР: ${BLOCK_NO_ANSWER}`,
  `БЛОК: ${BLOCK_QUESTION}; проверих: ${CHECKED}`,
].join('\n');

// К11: "отчет от 20 000 знака".
const LONG = ('Wrote 9 tests for the chart of accounts in packages/domain/src/chart/chart.test.ts; account 411 Клиенти is in class 4. ').repeat(200).slice(0, 20000);
assert.equal(LONG.length, 20000);

const lines = (body) => body.split('\n').filter((l) => l.trim() !== '');
const SOURCE_SLUGS = ['56490ba82b5d', 'd07b8efcf7a5', '08fc32d6adfb', '7c6c299abfc4', '619d67ca2a83', 'da41bab3b199', '5142a796f6ea']; // Agent notes: the seven links

// The kinds named in the askYoan(task, { kind: '...' }) calls of factory.mjs.
function askYoanKinds(src) {
  const kinds = [];
  for (const m of src.matchAll(/askYoan\(\s*\w+\s*,\s*\{/g)) {
    const k = /kind:\s*'([a-z_]+)'/.exec(src.slice(m.index, m.index + 300));
    if (k) kinds.push(k[1]);
  }
  return kinds;
}
// The body of a top-level function of factory.mjs.
function fnBody(src, header) {
  const start = src.indexOf(header);
  assert.notEqual(start, -1, `factory.mjs has ${header}`);
  return src.slice(start, src.indexOf('\n}\n', start));
}

// --- the sources (Какво правим, Agent notes) ---

test('К1: the seven source documents are one constant in factory/documents.mjs, and nowhere else in factory/', () => {
  assert.ok(Array.isArray(documents.SOURCE_DOCUMENTS), 'factory/documents.mjs exports SOURCE_DOCUMENTS (Agent notes: a constant)');
  assert.deepEqual(documents.SOURCE_DOCUMENTS.map((d) => d.slugId), SOURCE_SLUGS); // Agent notes: Discovery 1-5, Константин 18.11, закона 25.11
  for (const d of documents.SOURCE_DOCUMENTS) assert.equal(typeof d.title, 'string');
  for (const file of fs.readdirSync(path.join(ROOT, 'factory')).filter((f) => f.endsWith('.mjs') && f !== 'documents.mjs')) {
    const src = read(`factory/${file}`);
    for (const slug of SOURCE_SLUGS) assert.ok(!src.includes(slug), `Agent notes: ${slug} is only in documents.mjs, found in factory/${file}`);
  }
  assert.match(FACTORY_SRC, /SOURCE_DOCUMENTS/, 'factory.mjs reads the source documents from the constant'); // Agent notes: linearDocument by slugId
});

// --- К1 ---

test('К1: the message names the sources, carries the documents as documentsBlock gives them, and asks for the decision and its source in the summary', () => {
  const message = selfDecideMessage(DOCS);
  assert.ok(message.includes(documentsBlock(DOCS)), 'К1: "носи съдържанието на документите" (documentsBlock, as for a new session)');
  for (const d of DOCS) assert.ok(message.includes(d.content), `К1: the content of "${d.title}" is in the message`);
  assert.match(message, /Discovery 1/); // Какво правим: Discovery 1–5
  assert.match(message, /Константин/); // Какво правим: the two documents with Константин's answers
  assert.match(message, /lex\.bg/); // Какво правим: the law
  assert.match(message, /nra\.bg/); // Какво правим: НАП
  assert.match(message, /резюме/i); // К1: "казва да запише решението и източника в резюмето"
  assert.match(message, /източник/i); // К1: the source of the decision
});

test('К1: a question without БЛОК goes back to the same session with the message, not to Yoan, the first and the second time', () => {
  const sources = selfDecideMessage(DOCS);
  assert.equal(blockLine(QUESTION_REPORT), null); // К1: no "БЛОК:" line
  for (const asked of [0, 1]) {
    const step = questionStep({ report: QUESTION_REPORT, asked, mention: MENTION, sources });
    assert.equal(step.action, 'self', `К1: asked=${asked}: the task does not go to "Чака Йоан"`);
    assert.equal(step.body, undefined, 'К1: "В Linear не се пише нищо"');
    assert.ok(step.message.includes(sources), 'К1: the session gets the message with the sources and the documents');
  }
});

test('К1: a question without the three lines and without БЛОК also goes back to the session', () => {
  const report = 'Wrote 4 tests. Question: should I add an empty ChartModule? Proposed: yes.';
  const step = questionStep({ report, asked: 0, mention: MENTION, sources: selfDecideMessage(DOCS) });
  assert.equal(step.action, 'self'); // Какво правим: a task stops only with a БЛОК line
});

test('К1: the ledger records the question answered by the runner as status answered, kind question, auto true', () => {
  const entries = [...FACTORY_SRC.matchAll(/ledger\(\{([^}]*)\}\)/g)].map((m) => m[1]);
  const auto = entries.filter((e) => /status:\s*'answered'/.test(e) && /kind:\s*'question'/.test(e) && /auto:\s*true/.test(e));
  assert.equal(auto.length >= 1, true, "К1: a ledger({ status: 'answered', kind: 'question', auto: true }) entry in factory.mjs");
  assert.match(FACTORY_SRC, /selfDecideMessage\(/, 'К1: factory.mjs builds the message with selfDecideMessage');
});

// --- К2 ---

test('К2: the БЛОК line is read: the question and the sources checked', () => {
  assert.deepEqual(blockLine(blockReport()), { question: BLOCK_QUESTION, checked: CHECKED }); // К2: "БЛОК: <въпросът>; проверих: <източниците>"
  assert.equal(blockLine(`Report.\nБЛОК: ${BLOCK_QUESTION}`), null, 'К2: without "проверих:" it is not a БЛОК line');
  assert.equal(blockLine('Report.\nБЛОК: ; проверих: Discovery 2'), null, 'К2: an empty question is not a БЛОК line');
});

test('К2: with a БЛОК line the task goes to Yoan: the mention, then at most 5 lines with the question, proposal, no-answer and sources', () => {
  for (const asked of [0, 1, 2, 5]) {
    const step = questionStep({ report: blockReport(), asked, mention: MENTION, sources: selfDecideMessage(DOCS) });
    assert.equal(step.action, 'ask', `К2: asked=${asked}: a БЛОК goes to "Чака Йоан"`);
    const body = step.body;
    assert.ok(body.startsWith(MENTION), `К2: "със споменаване на Йоан":\n${body}`);
    assert.ok(lines(body).length <= 5, `К2: "най-много 5 реда", got ${lines(body).length}:\n${body}`);
    assert.ok(body.includes(BLOCK_QUESTION), 'К2: the question');
    assert.ok(body.includes(BLOCK_PROPOSE), 'К2: the proposal');
    assert.ok(body.includes(BLOCK_NO_ANSWER), 'К2: what happens without an answer');
    assert.ok(body.includes(CHECKED), 'К2: the sources checked');
    assert.doesNotMatch(body, /Wrote packages|Подробности/, 'Какво правим 2: no agent report in Linear');
  }
});

test('К2: blockBody, the comment of every askYoan, has the mention first, at most 5 lines and the PR link', () => {
  const body = blockBody({ mention: MENTION, question: BLOCK_QUESTION, propose: BLOCK_PROPOSE, noAnswer: BLOCK_NO_ANSWER, checked: CHECKED, pr: PR });
  assert.ok(body.startsWith(MENTION)); // К2
  assert.ok(lines(body).length <= 5, body); // К2
  for (const part of [BLOCK_QUESTION, BLOCK_PROPOSE, BLOCK_NO_ANSWER, CHECKED, PR]) assert.ok(body.includes(part), `К2: ${part} in:\n${body}`);
});

// --- К3 ---

test('К3: the third question without БЛОК is not sent back: the session goes on with its own ПРЕДЛАГАМ and writes it in the summary', () => {
  const sources = selfDecideMessage(DOCS);
  const step = questionStep({ report: QUESTION_REPORT, asked: 2, mention: MENTION, sources });
  assert.equal(step.action, 'propose'); // К3: "за трети път"
  assert.equal(step.body, undefined, 'К3: nothing for Yoan');
  assert.ok(step.message.includes(PROPOSE), `К3: "продължава с неговото ПРЕДЛАГАМ":\n${step.message}`);
  assert.match(step.message, /резюме/i, 'К3: "с указание да го запише в резюмето"');
  assert.equal(questionStep({ report: QUESTION_REPORT, asked: 3, mention: MENTION, sources }).action, 'propose'); // К3: also after
});

// --- К4 ---

test('К4: a reviewer question puts the К1 message in the PR description and runs the review again', () => {
  const message = selfDecideMessage(DOCS);
  const prBody = 'Closes INV-88: Фактура към "Техномаркет България" ЕАД (ЕИК 131234568).\n\n## Тестове\n\n6 теста.';
  const step = reviewQuestionStep({ prBody, message });
  assert.ok(step.prBody.includes(prBody), 'К4: the old description stays');
  assert.ok(step.prBody.includes(message), 'К4: "пише съобщението от К1 в описанието на PR-а"');
  assert.deepEqual(step.set, { needsReviewRerun: true }); // К4: "пуска ревюто отново"
  const review = { id: 1, user: { login: 'github-actions[bot]' }, commit_id: 'h1',
    body: 'Verdict: QUESTION\n<!-- invoicely-review verdict=QUESTION sha=h1 cost=0.3 -->' };
  const d = reviewDecision({ task: { pushedSha: 'h1', reviewSince: new Date(Date.now() - 5 * 60000).toISOString(), ...step.set },
    view: { state: 'OPEN', headRefOid: 'h1', mergeable: 'MERGEABLE' }, checks: [{ name: 'secret scan', bucket: 'pass' }, { name: 'review', bucket: 'pass' }], reviews: [review] });
  assert.equal(d.action, 'rerun'); // К4: with needsReviewRerun the same head is reviewed again
});

test('К4: Linear is not touched: no askYoan for a review question', () => {
  assert.ok(!askYoanKinds(FACTORY_SRC).includes('review_question'), 'К4: "Linear не се пипа"');
  assert.match(FACTORY_SRC, /reviewQuestionStep\(/, 'К4: factory.mjs uses reviewQuestionStep');
});

// --- К5 ---

const REVIEW = 'Verdict: FAIL\n\nFindings\n- critical packages/domain/src/vat/sales-cells.ts:41 - сумата не е в евроцентове.';
const FAILED = ['validate and hook tests'];

test('К5: after three rounds without PASS the runner gives two more fix rounds with the failed CI checks and the review findings', () => {
  for (const round of [1, 2, 3, 4, 5]) {
    const step = roundStep({ round, pr: PR, mention: MENTION, review: REVIEW, failed: FAILED });
    assert.equal(step.action, 'fix', `К5: round ${round} is a fix round, not "Чака Йоан"`);
    assert.ok(step.message.includes('сумата не е в евроцентове'), 'К5: the reviewer\'s findings');
    assert.ok(step.message.includes('validate and hook tests'), 'К5: the failed CI checks');
  }
  assert.match(roundStep({ round: 4, pr: PR, mention: MENTION, review: REVIEW, failed: FAILED }).message, /round 4 of 5/); // К5: 3 + 2 rounds
});

test('К5: after the fifth round the task goes to Yoan as a БЛОК with the PR link', () => {
  const step = roundStep({ round: 6, pr: PR, mention: MENTION, review: REVIEW, failed: FAILED });
  assert.equal(step.action, 'ask'); // К5: "след пети кръг"
  assert.ok(step.body.startsWith(MENTION), step.body);
  assert.ok(step.body.includes(PR), 'К5: "с линк към PR-а"');
  assert.match(step.body, /БЛОК/); // К5: "като БЛОК"
  assert.ok(lines(step.body).length <= 5, step.body); // К2, К11: short
  assert.match(FACTORY_SRC, /roundStep\(/, 'К5: factory.mjs uses roundStep');
});

// --- К6 ---

test('К6: a dispute over a test never goes to Yoan; test-author decides', () => {
  assert.ok(!askYoanKinds(FACTORY_SRC).includes('dispute'), 'К6: "задачата продължава без Йоан"');
});

// --- К7 ---

test('К7: over budget the runner raises the budget itself up to 3 times the initial one, then asks Yoan', () => {
  const initialUsd = 15; // README: budgetUsd default 15
  let cap = initialUsd;
  let raises = 0;
  for (;;) {
    const step = budgetStep({ budgetUsd: cap, initialUsd });
    if (step.action === 'ask') break;
    assert.equal(step.action, 'raise');
    assert.ok(step.budgetUsd > cap, `К7: the budget grows, ${cap} -> ${step.budgetUsd}`);
    assert.ok(step.budgetUsd <= 45, `К7: never above 3 x 15 = 45, got ${step.budgetUsd}`);
    cap = step.budgetUsd;
    raises += 1;
    assert.ok(raises < 100, 'К7: the raises end');
  }
  assert.ok(raises >= 1, 'К7: the first time over budget does not ask Yoan');
  assert.equal(cap, 45); // К7: "докато общият стигне 3 пъти началния"
  assert.deepEqual(budgetStep({ budgetUsd: 45, initialUsd: 15 }), { action: 'ask' }); // К7: "Едва над него"
  assert.equal(budgetStep({ budgetUsd: 15, initialUsd: 15 }).action, 'raise'); // К7
  assert.match(FACTORY_SRC, /budgetStep\(/, 'К7: factory.mjs uses budgetStep');
});

// --- К8 ---

test('К8: a stuck review runs once more by itself; only when stuck again does the task go to Yoan', () => {
  assert.deepEqual(reviewStuckStep({ reruns: 0 }), { action: 'rerun' }); // К8: "пуска го още веднъж сам"
  assert.deepEqual(reviewStuckStep({ reruns: 1 }), { action: 'ask' }); // К8: "ако заседне пак"
  assert.match(FACTORY_SRC, /reviewStuckStep\(/, 'К8: factory.mjs uses reviewStuckStep');
});

// --- К9 ---

test('К9: a merged UI task goes to Done with the label "Сутрешна проверка", not to "Чака Йоан"', () => {
  assert.deepEqual(mergedStep({ ui: true }), { state: 'Done', addLabels: ['Сутрешна проверка'] }); // К9
  assert.deepEqual(mergedStep({ ui: false }), { state: 'Done', addLabels: [] }); // К9: other tasks as before
  const finish = fnBody(FACTORY_SRC, 'async function finish(');
  assert.doesNotMatch(finish, /Чака Йоан/, 'К9: finish does not move the task to "Чака Йоан"');
  assert.doesNotMatch(finish, /ui_check/, 'К9: no "needs_answer" for the UI check');
  assert.match(finish, /mergedStep\(/, 'К9: finish uses mergedStep');
});

test('К9: the tasks that depend on the merged one start', () => {
  const dependent = { identifier: 'INV-97', title: 'Задача INV-97', gitBranchName: 'yoan/inv-97-x', description: '## Какво\n\nx',
    labels: { nodes: [] }, inverseRelations: { nodes: [{ type: 'blocks', issue: { identifier: 'INV-96', state: { type: 'completed' } } }] } };
  assert.deepEqual(planFromReady([dependent], new Set()).add.map((t) => t.issue), ['INV-97']); // К9: Done frees the blocked task
});

// --- К10 ---

const SENTENCE = 'Добавено е изчисляване на клетки 11 и 21 от дневника за продажби за октомври 2026.';
const mergeSummary = (report) => summaryBody({
  pr: PR, report,
  reviews: [{ round: 0, verdict: 'FAIL', findings: ['- major packages/domain/src/vat/sales-cells.ts:41 - сумата не е в евроцентове'] }, { round: 1, verdict: 'PASS', findings: [] }],
  cost: { sessions: 4.25, reviews: 0.9, total: 5.15 }, minutes: 85,
});

test('К10: the merge comment is at most 5 lines: Слято with the PR, one sentence, the review rounds, cost and time', () => {
  const body = mergeSummary(`${SENTENCE} Second sentence of the report.\n\n## Тестове\n\n- К1 ... К12.`);
  const ls = lines(body);
  assert.ok(ls.length <= 5, `К10: "най-много 5 реда", got ${ls.length}:\n${body}`);
  assert.equal(ls[0], `Слято: ${PR}`); // К10: "Слято: <линк към PR-а>"
  assert.ok(ls[1].includes(SENTENCE), `К10: what was done in one sentence:\n${body}`);
  assert.ok(!body.includes('Second sentence'), 'К10: one sentence only');
  assert.ok(ls.includes('Ревю: 2 кръга, забележките са в PR-а'), `К10: two reviews are 2 rounds:\n${body}`);
  assert.ok(body.includes('$5.15'), 'К10: the cost'); // cost.test.mjs: the cost is written as $X.XX
  assert.ok(body.includes('Време: 1 ч 25 мин.'), 'К10: the time'); // INV-69 check 1
  assert.doesNotMatch(body, /сумата не е в евроцентове|Кръг 0/, 'Какво правим 2: no list of the review findings in Linear');
  assert.doesNotMatch(body, /Подробности/, 'Какво правим 2: no folded details');
});

test('К10: the sentence is at most 200 characters, also from a long report', () => {
  const body = mergeSummary(LONG);
  const sentence = lines(body)[1];
  assert.ok(sentence.length <= 200, `К10: "до 200 знака", got ${sentence.length}`);
  assert.ok(lines(body).length <= 5, body);
});

test('К10: the agent\'s whole report is a PR comment, written before the merge', () => {
  const body = prReportBody({ issue: 'INV-96', report: LONG });
  assert.ok(body.includes(LONG), 'К10: "Пълният отчет на агента е коментар в PR-а"');
  const comment = FACTORY_SRC.indexOf('prReportBody(');
  const merge = FACTORY_SRC.indexOf("'pr', 'merge'");
  assert.notEqual(comment, -1, 'К10: factory.mjs writes the report with prReportBody');
  assert.notEqual(merge, -1);
  assert.ok(comment < merge, 'К10: "преди сливането"');
});

// --- К11 ---

test('К11: linearText keeps every Linear comment within 800 characters and leaves short ones as they are', () => {
  assert.ok(linearText(LONG).length <= 800, 'К11: 800 characters'); // К11
  assert.equal(linearText(`Слято: ${PR}`), `Слято: ${PR}`); // a short comment is not changed
  const comment = fnBody(FACTORY_SRC, 'async function comment(');
  assert.match(comment, /linearText\(/, 'К11: comment() passes every body through linearText');
});

test('К11: every function that makes a Linear comment stays within 800 characters with a report of 20 000 characters', () => {
  const sources = selfDecideMessage(DOCS);
  const bodies = {
    summaryBody: mergeSummary(LONG),
    'questionStep (БЛОК)': questionStep({ report: blockReport(LONG), asked: 0, mention: MENTION, sources }).body,
    blockBody: blockBody({ mention: MENTION, question: LONG, propose: LONG, noAnswer: LONG, checked: LONG, pr: PR }),
    'roundStep (ask)': roundStep({ round: 6, pr: PR, mention: MENTION, review: LONG, failed: FAILED }).body,
  };
  for (const [name, body] of Object.entries(bodies)) {
    assert.equal(typeof body, 'string', `${name} gives a comment`);
    assert.ok(body.length <= 800, `К11: ${name} gives ${body.length} characters`);
  }
  assert.ok(bodies['roundStep (ask)'].includes(PR), 'К5: the PR link survives a long review');
  assert.ok(bodies.summaryBody.startsWith(`Слято: ${PR}`), 'К10: the link survives a long report');
});

// --- the prompts (Agent notes) ---

const PROMPTS = ['factory/prompts/test-author.md', 'factory/prompts/implementer.md', 'agents/test-author.md', 'agents/implementer.md'];
for (const file of PROMPTS) {
  test(`К2: ${file} describes the БЛОК line with a Bulgarian example, only for a critical question no source settles`, () => {
    const text = read(file);
    const block = blockLine(text);
    assert.notEqual(block, null, `Agent notes: ${file} has an example "БЛОК: <въпросът>; проверих: <източниците>"`);
    assert.match(block.question, /[А-Яа-я]{3}/, 'Agent notes: the example is in Bulgarian');
    assert.match(text, /критич/i, 'Agent notes: БЛОК is only for a critical question');
    assert.match(text, /lex\.bg/, 'Agent notes: the prompt names the sources to check first');
  });
}

// --- К12 ---

test('К12: CI runs node --test factory/test/*.test.mjs, the old tests and these', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // К12
});
