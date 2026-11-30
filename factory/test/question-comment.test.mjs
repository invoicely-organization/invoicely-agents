import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { answerAfter } from '../linear-sync.mjs';
import * as lib from '../lib.mjs';

// A namespace import, so that a missing export fails each test that needs it, not the whole file.
const need = (name) => { assert.equal(typeof lib[name], 'function', `factory/lib.mjs exports ${name}`); return lib[name]; };
const questionLines = (...a) => need('questionLines')(...a);
const questionStep = (...a) => need('questionStep')(...a);

// INV-95: the questions to Yoan are short, in Bulgarian, with the question on top.
//
// Contract (the task names no function, so these tests set it; both are pure and live in factory/lib.mjs):
// - questionLines(report) -> { question, propose, noAnswer } with the text after "ВЪПРОС:", "ПРЕДЛАГАМ:" and
//   "БЕЗ ОТГОВОР:" (each on its own line of the agent's report), or null when any of the three is missing or empty.
// - questionStep({ report, retried, mention }) -> what the runner does with an agent's question:
//   { action: 'retry', message } to run the same agent once more with an instruction to add the three lines, or
//   { action: 'ask', body } with the Linear comment for Yoan. `retried` is true when the agent already had its retry.
//   `mention` is the text from linear.mjs mention(), put first in the comment.
// factory.mjs uses questionStep wherever it now sends `details: r.report.slice(0, 3000)` to askYoan (Agent notes).

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const MENTION = '[@yoan](https://linear.app/invoicely-project/profiles/yoan)';
const QUESTION = 'Да добавя ли празен ChartModule, защото К1 го иска, а днес го няма?'; // task example
const PROPOSE = 'да, празен, без логика.'; // task example
const NO_ANSWER = 'задачата стои.'; // task example

const REPORT_WITH_LINES = [
  'Wrote factory/test/chart.test.mjs with 4 tests; K1 needs a ChartModule export that does not exist.',
  'Tests run with node --test factory/test/*.test.mjs; K2 to K4 fail on the missing module.',
  '',
  `ВЪПРОС: ${QUESTION}`,
  `ПРЕДЛАГАМ: ${PROPOSE}`,
  `БЕЗ ОТГОВОР: ${NO_ANSWER}`,
].join('\n');

const REPORT_WITHOUT_LINES = [
  'Wrote factory/test/chart.test.mjs with 4 tests.',
  'Question: should I add an empty ChartModule? Proposed answer: yes, empty. If nobody answers: the task waits.',
].join('\n');

// A long English report, as on INV-91 (30.11.2026): far over the 3000 characters the runner cuts today.
const LONG_REPORT = [
  'REPORT-START Wrote 9 tests for the chart of accounts in packages/domain/src/chart/chart.test.ts.',
  ...Array.from({ length: 80 }, (_, i) => `- criterion ${i + 1}: test "criterion ${i + 1}: account 411 Клиенти is in class 4" fails with ERR_MODULE_NOT_FOUND.`),
  `ВЪПРОС: ${QUESTION}`,
  `ПРЕДЛАГАМ: ${PROPOSE}`,
  `БЕЗ ОТГОВОР: ${NO_ANSWER}`,
  'REPORT-END',
].join('\n');

// The lines of the comment before the "+++ Подробности" line, without empty ones.
function headLines(body) {
  const lines = body.split('\n');
  const at = lines.findIndex((l) => l.trim() === '+++ Подробности');
  assert.ok(at > 0, `expected a "+++ Подробности" line below the three lines in:\n${body}`);
  return lines.slice(0, at).filter((l) => l.trim() !== '');
}
// "**Въпрос:** x" or "Въпрос: x" -> the label and the text, after an optional mention at the start.
const labelled = (line, label) => {
  const m = new RegExp(`^\\s*(?:\\[@[^\\]]*\\]\\([^)]*\\)\\s*|@\\S+\\s*)?\\**${label}:\\**\\s*(.*)$`).exec(line);
  return m ? m[1].trim() : null;
};
// The text between "+++ Подробности" and the closing "+++".
function details(body) {
  const m = /^\+\+\+ Подробности\s*\n([\s\S]*?)\n\+\+\+\s*$/m.exec(body);
  assert.ok(m, `expected a closed "+++ Подробности" ... "+++" block in:\n${body}`);
  return m[1];
}

const ask = (report, retried = false) => {
  const step = questionStep({ report, retried, mention: MENTION });
  assert.equal(step.action, 'ask', `expected the question to go to Yoan, got ${JSON.stringify(step)}`);
  return step.body;
};

// --- K1 ---

test('K1: the agent\'s three lines ВЪПРОС, ПРЕДЛАГАМ, БЕЗ ОТГОВОР are read from its report', () => {
  assert.deepEqual(questionLines(REPORT_WITH_LINES), { question: QUESTION, propose: PROPOSE, noAnswer: NO_ANSWER }); // K1, task example
});

test('K1: the comment starts with "Въпрос:", "Предлагам:", "Без отговор:", one sentence each, at most 5 lines before "Подробности"', () => {
  const body = ask(REPORT_WITH_LINES);
  const head = headLines(body);
  assert.ok(head[0].startsWith(MENTION), `the comment starts with the mention of Yoan:\n${body}`); // task example: "@Йоан **Въпрос:** ..."
  assert.equal(labelled(head[0], 'Въпрос'), QUESTION); // K1: first line is the question
  assert.equal(labelled(head[1], 'Предлагам'), PROPOSE); // K1: second line is the proposal
  assert.equal(labelled(head[2], 'Без отговор'), NO_ANSWER); // K1: third line is what happens without an answer
  assert.ok(head.length <= 5, `K1: at most 5 lines before "Подробности", got ${head.length}:\n${head.join('\n')}`); // K1
  assert.doesNotMatch(head.join('\n'), /Wrote factory\/test|node --test/, 'the English report is not above "Подробности"'); // K1/K2
});

test('K1: the old "Чака: отговор на въпроса на ..." header with the report under it is gone', () => {
  const body = ask(REPORT_WITH_LINES);
  assert.doesNotMatch(headLines(body)[0], /Чака/, 'the comment starts with the question, not "Чака:"'); // K1 and "Защо"
});

test('K1: the factory sends no report cut at 3000 characters and builds every question with questionStep', () => {
  const src = read('factory/factory.mjs');
  assert.doesNotMatch(src, /report\.slice\(0, 3000\)/, 'Agent notes: details: r.report.slice(0, 3000) is replaced'); // Agent notes, K2
  assert.match(src, /\bquestionStep\s*\(/, 'factory.mjs builds the question comment with questionStep'); // K1, K3
});

// --- K2 ---

test('K2: a long report is whole in the closed "+++ Подробности" ... "+++" block under the three lines', () => {
  assert.ok(LONG_REPORT.length > 3000, 'the fixture is longer than the 3000 characters cut today');
  const body = ask(LONG_REPORT);
  const inside = details(body);
  assert.ok(inside.includes('REPORT-START'), 'K2: the start of the report is in Подробности');
  assert.ok(inside.includes('REPORT-END'), 'K2: the end of the report is in Подробности, nothing is cut');
  assert.ok(inside.includes('criterion 80: test'), 'K2: the whole report, also past 3000 characters');
  const top = body.indexOf('Въпрос:');
  const block = body.indexOf('+++ Подробности');
  assert.ok(top >= 0 && top < block, 'K2: the three lines are above the block, not under it');
  assert.ok(!body.slice(0, block).includes('REPORT-START'), 'K2: no part of the report is above the three lines');
  assert.equal(labelled(headLines(body)[0], 'Въпрос'), QUESTION); // K1/K2: the question is still on top
});

// --- K3 ---

test('K3: a question without the three lines does not go to Yoan; the same agent runs again with an instruction to add them', () => {
  assert.equal(questionLines(REPORT_WITHOUT_LINES), null); // K3: no three lines
  const step = questionStep({ report: REPORT_WITHOUT_LINES, retried: false, mention: MENTION });
  assert.equal(step.action, 'retry'); // K3: Yoan gets no comment
  assert.equal(step.body, undefined, 'K3: no comment for Yoan on the first time');
  for (const label of ['ВЪПРОС:', 'ПРЕДЛАГАМ:', 'БЕЗ ОТГОВОР:']) {
    assert.ok(step.message.includes(label), `K3: the instruction names ${label}:\n${step.message}`);
  }
});

test('K3: a missing or empty line counts as no three lines', () => {
  const twoOnly = `Report.\nВЪПРОС: ${QUESTION}\nПРЕДЛАГАМ: ${PROPOSE}`;
  const emptyThird = `Report.\nВЪПРОС: ${QUESTION}\nПРЕДЛАГАМ: ${PROPOSE}\nБЕЗ ОТГОВОР:`;
  assert.equal(questionLines(twoOnly), null); // K3: three lines are needed
  assert.equal(questionLines(emptyThird), null); // K3: one sentence each, not an empty line
  assert.equal(questionStep({ report: twoOnly, retried: false, mention: MENTION }).action, 'retry'); // K3
});

test('K3: without the three lines the second time, the comment is "Въпрос: агентът спря без ясен въпрос" and the report is in Подробности', () => {
  const body = ask(REPORT_WITHOUT_LINES, true);
  assert.equal(labelled(headLines(body)[0], 'Въпрос'), 'агентът спря без ясен въпрос'); // K3, literal
  assert.ok(headLines(body).length <= 5, 'K1: at most 5 lines before "Подробности"');
  assert.ok(details(body).includes('should I add an empty ChartModule?'), 'K3: the report is in Подробности');
});

test('K3: a question with the three lines goes to Yoan the first time, without a retry', () => {
  assert.equal(questionStep({ report: REPORT_WITH_LINES, retried: false, mention: MENTION }).action, 'ask'); // K3: the retry is only for a missing line
});

// --- K4 ---

test('K4: Yoan\'s answer after the new question comment is found as before; the comment itself is not taken for his answer', () => {
  const since = '2026-11-30T09:00:00Z';
  const body = ask(REPORT_WITH_LINES);
  const comments = [
    // Without the app's credentials the runner writes as Yoan, so his own id is on the question.
    { user: { id: 'y' }, createdAt: '2026-11-30T09:00:05Z', body },
    { user: { id: 'app' }, createdAt: '2026-11-30T09:00:06Z', body },
    { user: { id: 'y' }, createdAt: '2026-11-30T09:40:00Z', body: 'да' },
  ];
  assert.equal(answerAfter(comments, 'y', since), 'да'); // K4: the answer is Yoan's "да"
  assert.equal(answerAfter(comments.slice(0, 2), 'y', since), null); // K4: the runner's question is not an answer
});

// --- K5 ---

const PROMPTS = ['factory/prompts/test-author.md', 'factory/prompts/implementer.md', 'agents/test-author.md', 'agents/implementer.md', 'agents/reviewer.md'];

for (const file of PROMPTS) {
  test(`K5: ${file} describes the three lines with an example in Bulgarian`, () => {
    const text = read(file);
    for (const label of ['ВЪПРОС:', 'ПРЕДЛАГАМ:', 'БЕЗ ОТГОВОР:']) {
      assert.ok(text.includes(label), `K5: ${file} names ${label}`);
      // K5: an example, i.e. the label followed by a Bulgarian sentence on the same line.
      assert.match(text, new RegExp(`${label}[ \\t*\`]*[А-Яа-я][^\\n]*[А-Яа-я]`), `K5: ${file} has a Bulgarian example after ${label}`);
    }
  });
}

test('K5: the example in each prompt is three lines the runner accepts', () => {
  for (const file of PROMPTS) {
    assert.notEqual(questionLines(read(file)), null, `K5: the example in ${file} passes questionLines`);
  }
});

// --- K6 ---

test('K6: CI runs node --test over the factory tests, so these tests gate the merge', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // K6
});
