import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as gitCheck from '../git-check.mjs';
import * as lib from '../lib.mjs';

// INV-191: the PR description follows the last fix round, and a red check meets the current main before a fix round.
//
// Contract (the task names the code to change but no new functions, so test-author sets it):
// factory/lib.mjs
//   replaceDoneSection(body, report) -> string | null  pure. The PR description with the section "## Какво е направено"
//     (its heading down to the runner's next heading "## Тестове (test-author)") holding `report`, in the form openPr
//     writes it: '## Какво е направено\n\n<report>\n\n## Тестове (test-author)'. Everything else byte for byte as it was
//     (К1). null when there is nothing to write: a report that is empty or only whitespace (К3), or a body without the
//     section. null means the runner does not edit the description.
//   redCiStep({ issue, failed, mainAhead, merged = false }) -> what the runner does with a fix decision of reviewDecision:
//     failed non-empty, mainAhead, not merged -> { action: 'merge-main', line, set }  merge main first, no fix round (К4);
//        line = '<issue>: main merged in before a fix round (<failed joined by ", ">)' (К4);
//        set = the queue fields to store (it marks that main was merged before this fix round); never `round` (К5).
//     otherwise -> { action: 'fix' }: no red check (only the review's FAIL), main has nothing new (К8), or main was
//        merged in already for this red check and it is still red (К6).
// factory/git-check.mjs
//   mainAhead(wt) -> boolean  true when origin/main has a commit that is not in HEAD:
//     `git merge-base --is-ancestor origin/main HEAD` fails (Agent notes); it may `git fetch` first.
//   mergeOriginMain(wt, env = process.env) -> { merged: true } | { conflicts: string[] }  fetches origin and merges
//     origin/main into the copy with --no-edit; on a conflict the merge stays open and the unmerged files are given.
// factory/factory.mjs
//   publish: after the push of a fix round, the description is updated with replaceDoneSection(body, <the round's
//     report>) through editPrBody, before the task goes back to the review (stage 'review'); a null result edits
//     nothing. The report still goes as a PR comment, as today.
//   processReview: on a 'fix' decision it asks mainAhead and redCiStep; 'merge-main' calls mergeMain(task) (push as
//     the bot), logs the step's line and stores its `set`; a conflict goes through routeConflicts as today (К7).
//     mergeMain merges with mergeOriginMain. fixRound clears the mark, so the next red check may merge main again.

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY_SRC = read('factory/factory.mjs');

// A namespace import, so that a missing export fails each test that needs it, not the whole file.
const need = (mod, file, name) => { assert.equal(typeof mod[name], 'function', `${file} exports ${name} (INV-191)`); return mod[name]; };
const L = (name) => (...a) => need(lib, 'factory/lib.mjs', name)(...a);
const G = (name) => (...a) => need(gitCheck, 'factory/git-check.mjs', name)(...a);
const replaceDoneSection = L('replaceDoneSection');
const redCiStep = L('redCiStep');
const mainAhead = G('mainAhead');
const mergeOriginMain = G('mergeOriginMain');
const { reviewDecision } = lib;
const { unmergedFiles, mergeInProgress } = gitCheck;

// A check on factory.mjs's source that does not print the whole source when it fails.
const has = (src, re, message) => assert.ok(re.test(src), message);

// The body of a top-level function of factory.mjs.
function fnBody(src, header) {
  const start = src.indexOf(header);
  assert.notEqual(start, -1, `factory.mjs has ${header}`);
  return src.slice(start, src.indexOf('\n}\n', start));
}

// --- The description of PR #20 (INV-77), as openPr wrote it, with Yoan's answer added later (Защо 1, Agent notes) ---

const TASK_TEXT = [
  '# INV-77: Чернова: сметкоплан на баланс със съответствието към НАП',
  '',
  '## Защо',
  '',
  'Константин води "Строймаркет Пловдив" ООД (ЕИК 204567893, ДДС BG204567893) и иска баланс по сметкоплана, който НАП разпознава.',
  '',
  '## Какво правим',
  '',
  '1. Сметкопланът на баланса: сметки от група 1 до група 7, всяка с реда от баланса.',
  '2. Съответствието към НАП: всяка сметка има код по образеца на годишния отчет.',
  '',
  '## Извън обхвата',
  '',
  '* Отчетът за приходите и разходите.',
  '',
  '## Критерии за приемане',
  '',
  '* **К1.** Когато отворя сметкоплана, тогава виждам сметка 411 "Клиенти" на ред "Вземания от клиенти".',
  '* **К10.** Когато задачата е готова, тогава резюмето за Константин е в описанието на PR-а.',
  '',
  '+++ Agent notes',
  '',
  '* Сметкопланът е в `packages/domain/src/ledger/chart.ts`.',
  '',
  '+++',
].join('\n');

const ROUND_0 = [
  'Сметкопланът на баланса е в `packages/domain/src/ledger/chart.ts`: 96 сметки от група 1 до група 7.',
  '',
  '### Резюме за Константин (К10)',
  '',
  'Сметка 411 "Клиенти" е на ред "Вземания от клиенти". Сметка 503 "Разплащателна сметка" е на ред "Парични средства".',
  '',
  '<details>',
  '<summary>Сметките (96)</summary>',
  '',
  '| Сметка | Ред в баланса | Код НАП |',
  '|---|---|---|',
  '| 411 | Вземания от клиенти | 1120 |',
  '| 503 | Парични средства | 1310 |',
  '',
  '</details>',
  '',
  'RESULT: DONE',
].join('\n');

const ROLE = [
  '<details>',
  '<summary>Правила на ролята: domain</summary>',
  '',
  'Задачата е с етикет `domain`. PR-ът пипа само `packages/domain/**`; файл извън тях е "critical".',
  '',
  '## Правила',
  '',
  '- Парите са цели евроцентове.',
  '',
  '</details>',
].join('\n');

const DOCS = [
  '<details>',
  '<summary>Документи (2)</summary>',
  '',
  '### Discovery 3: Счетоводство',
  '',
  'https://linear.app/invoicely-project/document/discovery-3-schetovodstvo-1a2b3c4d5e6f',
  '',
  '## Сметкоплан',
  '',
  'Национален сметкоплан, групи 1 до 7. Сметка 411 е "Клиенти".',
  '',
  '## Какво е направено досега',
  '',
  'Нищо по баланса.',
  '',
  '---',
  '',
  '### Отговорите на Константин (18.11.2026)',
  '',
  'https://linear.app/invoicely-project/document/otgovorite-na-konstantin-2b3c4d5e6f7a',
  '',
  '1. Балансът е по образеца на НАП за годишния отчет.',
  '',
  '</details>',
].join('\n');

const ANSWER = '## Отговор на Йоан на въпроса на reviewer-а\n\nДа, сметка 499 остава в група 4.';

const HEAD_BEFORE = ['## Задачата', '', TASK_TEXT, ''].join('\n');
const TESTS_AND_REST = [
  '## Тестове (test-author)', '', 'in commit 3f9a1c2b7d: packages/domain/src/ledger/chart.test.ts', '',
  ROLE, '', DOCS, '', 'Linear: INV-77',
].join('\n');
const bodyWith = (report) => `${HEAD_BEFORE}\n## Какво е направено\n\n${report}\n\n${TESTS_AND_REST}\n\n${ANSWER}\n`;
const PR20 = bodyWith(ROUND_0);

// The implementer's report of fix round 5 (Защо 1: it fixed the summary in rounds 2, 4 and 5).
const ROUND_5 = [
  'Поправих кода на НАП за сметка 503 и резюмето.',
  '',
  '### Резюме за Константин (К10)',
  '',
  'Сметка 411 "Клиенти" е на ред "Вземания от клиенти" с код 1120. Сметка 503 "Разплащателна сметка" е на ред "Парични средства" с код 1320.',
  '',
  'RESULT: DONE',
].join('\n');

// --- К1 ---

test('К1: after a fix round the "Какво е направено" section of PR #20 is the last report, the old text is gone', () => {
  assert.ok(PR20.length > 2000, 'Agent notes: a long description, with collapsed sections');
  const next = replaceDoneSection(PR20, ROUND_5);
  assert.equal(next, bodyWith(ROUND_5)); // К1: the section is this report; nothing else changed
  assert.ok(next.includes('с код 1320'), 'К1: the new text');
  assert.ok(!next.includes('Сметките (96)'), 'К1: "старият текст го няма"');
  assert.ok(!next.includes('96 сметки'), 'К1: "старият текст го няма"');
  assert.equal(next.split('### Резюме за Константин (К10)').length, 2, 'К1: one summary, the new one');
});

test('К1: "Задачата", "Тестове", "Документи" and Yoan\'s answers stay as they were', () => {
  const next = replaceDoneSection(PR20, ROUND_5);
  assert.ok(next.startsWith(HEAD_BEFORE), 'К1: "Задачата" untouched');
  assert.ok(next.endsWith(`${TESTS_AND_REST}\n\n${ANSWER}\n`), 'К1: "Тестове", the role, "Документи", Linear and the answer untouched');
  assert.ok(next.includes('## Какво е направено досега\n\nНищо по баланса.'), 'К1: a document\'s own headings are not the section');
});

test('К1: the next round replaces it again, also when the report has a "## " heading of its own', () => {
  const round2 = 'Поправих сметка 499.\n\n## Бележки\n\nСметка 499 е в група 4.\n\n### Резюме за Константин (К10)\n\nСметка 499 "Други кредитори" е на ред "Други задължения".';
  const after2 = replaceDoneSection(PR20, round2);
  assert.equal(after2, bodyWith(round2)); // К1
  const after5 = replaceDoneSection(after2, ROUND_5);
  assert.equal(after5, bodyWith(ROUND_5)); // Agent notes: down to "## Тестове (test-author)", the heading the runner writes
  assert.ok(!after5.includes('## Бележки'), 'К1: "старият текст го няма"');
});

test('К1: publish writes the last report into the description after the push and before the review, and keeps the comment', () => {
  const body = fnBody(FACTORY_SRC, 'async function publish(');
  const pushAt = body.indexOf('push(');
  const replaceAt = body.search(/replaceDoneSection\s*\(|editPrBody\s*\(/);
  const reviewAt = body.indexOf("stage: 'review'");
  has(FACTORY_SRC, /\breplaceDoneSection\s*\(/, 'К1: factory.mjs uses replaceDoneSection');
  assert.notEqual(replaceAt, -1, 'К1: publish updates the description');
  assert.ok(pushAt !== -1 && pushAt < replaceAt, 'К1: "след push-а"');
  assert.ok(replaceAt < reviewAt, 'К2: "преди ревюто да тръгне отново"');
  has(body, /prComment\s*\(/, 'Какво правим 1: "старите отчети остават като коментари, както сега"');
});

// --- К2 ---

test('К2: a round without file changes but with a new report updates the description too', () => {
  // The description depends only on the report: the same head, a new report (Защо 1: rounds 2, 4 and 5).
  const report = 'Нищо в кода не се смени: тестовете минават.\n\n### Резюме за Константин (К10)\n\nСметка 411 "Клиенти" е на ред "Вземания от клиенти" с код 1120.';
  assert.equal(replaceDoneSection(PR20, report), bodyWith(report)); // К2
  const body = fnBody(FACTORY_SRC, 'async function publish(');
  const replaceAt = body.search(/replaceDoneSection\s*\(|editPrBody\s*\(/);
  const rerunAt = body.indexOf('needsReviewRerun');
  assert.ok(replaceAt !== -1 && rerunAt !== -1 && replaceAt < rerunAt, 'К2: the description changes before the review runs again on the same head');
});

// --- К3 ---

test('К3: an empty report leaves the description untouched', () => {
  assert.equal(replaceDoneSection(PR20, ''), null); // К3: "описанието не се пипа"
  assert.equal(replaceDoneSection(PR20, '   \n\n'), null); // К3
  assert.equal(replaceDoneSection(PR20, undefined), null); // К3
});

// --- К4, К5, К6, К8: the step for a red check ---

const LINE = 'INV-94: main merged in before a fix round (secret scan)'; // К4

test('К4: a red check with a newer main merges main first and logs it, no fix round', () => {
  const step = redCiStep({ issue: 'INV-94', failed: ['secret scan'], mainAhead: true });
  assert.equal(step.action, 'merge-main'); // К4: "слива main в клона ... и не пуска implementer-а"
  assert.equal(step.line, LINE); // К4
  const two = redCiStep({ issue: 'INV-115', failed: ['secret scan', 'validate and hook tests'], mainAhead: true });
  assert.equal(two.line, 'INV-115: main merged in before a fix round (secret scan, validate and hook tests)'); // К4: "<проверките>"
});

test('К4: only a red check merges main; a review FAIL with green CI is a fix round as now', () => {
  assert.equal(redCiStep({ issue: 'INV-77', failed: [], mainAhead: true }).action, 'fix'); // Какво правим 2: "когато проверка в CI е червена"
});

test('К4: processReview asks mainAhead and redCiStep and merges with mergeMain, which pushes as the bot', () => {
  const review = fnBody(FACTORY_SRC, 'async function processReview(');
  has(review,/\bmainAhead\s*\(/, 'К4: processReview checks main');
  has(review,/\bredCiStep\s*\(/, 'К4: processReview decides with redCiStep');
  assert.ok(review.indexOf('redCiStep(') < review.lastIndexOf('mergeMain(task'), 'К4: the merge follows the step');
  const merge = fnBody(FACTORY_SRC, 'async function mergeMain(');
  has(merge,/\bmergeOriginMain\s*\(/, 'К4: the merge goes through mergeOriginMain');
  has(merge,/\bpush\s*\(/, 'К4: "прави push от името на бота"');
});

test('К5: after the merge green checks and a PASS merge the PR, and the round counter has not grown', () => {
  const task = { issue: 'INV-94', round: 2, pushedSha: 'h1', reviewSince: '2026-12-01T22:00:00Z' };
  const step = redCiStep({ issue: task.issue, failed: ['secret scan'], mainAhead: true });
  assert.equal(step.action, 'merge-main');
  assert.ok(step.set && typeof step.set === 'object', 'К5: the step says what to store');
  assert.ok(!('round' in step.set), 'Какво правим 3: "сливането не се брои за кръг поправка"');
  const after = { ...task, ...step.set, pushedSha: 'h2', reviewSince: '2026-12-01T22:05:00Z' };
  const BOT = { login: 'github-actions[bot]' };
  const pass = { id: 7, user: BOT, commit_id: 'h2', body: '## Ревю: PASS\n\nVerdict: PASS\n\n<!-- invoicely-review verdict=PASS sha=h2 cost=0.3810 -->' };
  const green = [{ name: 'validate and hook tests', bucket: 'pass' }, { name: 'secret scan', bucket: 'pass' }, { name: 'review / review', bucket: 'pass' }];
  const d = reviewDecision({ task: after, view: { state: 'OPEN', headRefOid: 'h2', mergeable: 'MERGEABLE' }, checks: green, reviews: [pass], now: Date.parse('2026-12-01T22:10:00Z') });
  assert.equal(d.action, 'merge'); // К5: "PR-ът се слива"
  assert.equal(after.round, 2); // К5: "броячът на кръговете не е пораснал"
});

test('К6: still red after the merge, a fix round starts as now, with the CI log', () => {
  const step = redCiStep({ issue: 'INV-94', failed: ['secret scan'], mainAhead: false, merged: true });
  assert.equal(step.action, 'fix'); // К6
  assert.equal(redCiStep({ issue: 'INV-94', failed: ['secret scan'], mainAhead: true, merged: true }).action, 'fix', 'К6: main merged once for this red check is enough, even if main moved again');
  const review = fnBody(FACTORY_SRC, 'async function processReview(');
  has(review,/fixRound\s*\(\s*task\s*,\s*\{[^}]*\bchecks\b/, 'К6: "с лога на CI": fixRound gets the checks');
});

test('К8: with nothing new in main, the fix round starts at once', () => {
  assert.deepEqual(redCiStep({ issue: 'INV-94', failed: ['secret scan'], mainAhead: false }), { action: 'fix' }); // К8
});

// --- A real git repo: origin with main, a copy on the task's branch (Готово е: "истинско git хранилище") ---

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const CHART = 'packages/domain/src/ledger/chart.ts';
const SCAN = '.gitleaks.toml';
const BRANCH = 'inv-94-e2e-ramka-playwright';

function repos() {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'inv-191-'));
  const origin = path.join(tmp, 'origin');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  write(origin, CHART, "export const chart = [{ account: '411', line: 'Вземания от клиенти' }];\n");
  write(origin, SCAN, '[allowlist]\npaths = []\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-q', '-m', 'base');
  git(tmp, 'clone', '-q', origin, wt);
  git(wt, 'config', 'user.name', 't');
  git(wt, 'config', 'user.email', 't@t');
  git(wt, 'checkout', '-q', '-b', BRANCH);
  write(wt, 'e2e/invoice.spec.ts', "test('фактура 0000000417', async () => {});\n");
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'INV-94: e2e');
  return { origin, wt };
}

// INV-189 in main: the secret scan's fix (Защо 2).
const fixInMain = (origin) => {
  write(origin, SCAN, "[allowlist]\npaths = ['factory/test/github-app.test.mjs']\n");
  git(origin, 'commit', '-q', '-am', 'INV-189: secret scan');
};

test('К4: mainAhead is true when main has a commit that is not in the branch', () => {
  const { origin, wt } = repos();
  fixInMain(origin);
  git(wt, 'fetch', '-q', 'origin');
  assert.equal(mainAhead(wt), true); // К4: "main има commit, който не е в клона"
});

test('К8: mainAhead is false when main has nothing new for the branch', () => {
  const { wt } = repos();
  git(wt, 'fetch', '-q', 'origin');
  assert.equal(mainAhead(wt), false); // К8: "main няма нови commit-и спрямо клона"
});

test('К4: mergeOriginMain merges main into the branch cleanly, with a merge commit, and main is no longer ahead', () => {
  const { origin, wt } = repos();
  fixInMain(origin);
  const before = git(wt, 'rev-parse', 'HEAD');
  const result = mergeOriginMain(wt, env);
  assert.deepEqual(result, { merged: true }); // Какво правим 2: "чисто сливане"
  assert.equal(mergeInProgress(wt), false);
  const parents = git(wt, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
  assert.equal(parents.length, 3, 'Какво правим 2: a merge commit');
  assert.equal(parents[1], before, 'the branch\'s work is the first parent');
  assert.equal(git(wt, 'show', `HEAD:${SCAN}`), "[allowlist]\npaths = ['factory/test/github-app.test.mjs']", 'К4: main\'s fix is in the branch');
  assert.ok(git(wt, 'show', 'HEAD:e2e/invoice.spec.ts').includes('0000000417'), 'the branch keeps its files');
  assert.equal(mainAhead(wt), false, 'К6: after the merge main is not ahead');
});

test('К7: a merge of main with a conflict stays open with its files, for the conflict path as now', () => {
  const { origin, wt } = repos();
  write(wt, CHART, "export const chart = [{ account: '411', line: 'Вземания от клиенти', nap: '1120' }];\n");
  git(wt, 'commit', '-q', '-am', 'INV-94: chart');
  write(origin, CHART, "export const chart = [{ account: '411', line: 'Вземания от клиенти и доставчици' }];\n");
  git(origin, 'commit', '-q', '-am', 'INV-77: chart');
  const result = mergeOriginMain(wt, env);
  assert.deepEqual(result, { conflicts: [CHART] }); // К7
  assert.equal(mergeInProgress(wt), true, 'К7: the merge stays open for INV-186/187\'s order');
  assert.deepEqual(unmergedFiles(wt), [CHART]);
  const review = fnBody(FACTORY_SRC, 'async function processReview(');
  has(review,/\brouteConflicts\s*\(/, 'К7: "важи сегашният ред за конфликти"');
});

// --- К9 ---

test('К9: CI runs node --test factory/test/*.test.mjs, the old tests and these', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // К9
});
