// The design check of a frontend task before its PR is reviewed (Yoan, 01.12.2026): the decisions of design-check.mjs,
// the role's files, and the places in the runner that use them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DESIGN_OPEN_HEADING, DESIGN_ROLE, DESIGN_TOOLS, MAX_DESIGN_ROUNDS, designCheckStep, designFixMessage, designRecheckMessage, designResult, designScreens,
  designSection, designStep, webFiles, withDesignSection,
} from '../design-check.mjs';
import { fillTemplate, sessionArgs, sessionModel } from '../lib.mjs';
import { parseFinding, findingParts, verdictOf } from '../review-score.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const FAIL = [
  'Verdict: FAIL',
  '',
  'Screens: A0-dobavi-klient--po-eik.png, A0-dobavi-klient--eik-namerena.png',
  '',
  'Built: apps/web/src/screens/company-new/company-new-screen.tsx; няма снимки на построения екран, сверено по кода',
  '',
  'Findings',
  '- critical [design] apps/web/src/screens/company-new/company-new-screen.tsx:63 - намерената фирма се отваря в диалог, а в прототипа е карта на страницата. Fix: покажи я като карта под полето. Evidence: A0-dobavi-klient--eik-namerena.png. Owner: implementer.',
  '- nit-now [design] apps/web/src/screens/company-new/texts.ts:12 - бутонът е „Търси“, а в прототипа е „Намери“. Fix: „Намери“. Evidence: A0-dobavi-klient--po-eik.png.',
].join('\n');
const PASS = 'Verdict: PASS\n\nScreens: A1-tablo.png\n\nBuilt: apps/web/src/screens/dashboard/dashboard-screen.tsx\n\nFindings\n- nit [design] apps/web/src/screens/dashboard/texts.ts:4 - заглавието е „Фирми“, а в прототипа е „Табло“. Fix: „Табло“. Evidence: A1-tablo.png.';

test('the check runs only for a frontend task whose web files changed, and only with the prototype there', () => {
  const web = ['apps/web/src/screens/company-new/texts.ts', 'e2e/company.test.mjs'];
  assert.deepEqual(designCheckStep({ role: 'frontend', files: web, hasPrototype: true }), { action: 'check' });
  assert.equal(designCheckStep({ role: 'backend', files: web, hasPrototype: true }).action, 'publish');
  assert.equal(designCheckStep({ role: null, files: web, hasPrototype: true }).action, 'publish');
  // A fix round that changed no file of the web app is not checked again.
  assert.deepEqual(designCheckStep({ role: 'frontend', files: ['e2e/company.test.mjs', 'README.md'], hasPrototype: true }), { action: 'publish' });
  // No knowledge folder or no INDEX.md: skipped with one log line, nothing else changes.
  const skipped = designCheckStep({ role: 'frontend', files: web, hasPrototype: false });
  assert.equal(skipped.action, 'publish');
  assert.match(skipped.log, /INDEX\.md is missing; the design check is skipped/);
  assert.equal(designCheckStep({ role: 'backend', files: web, hasPrototype: false }).log, undefined);
  // A design round is always checked again, also when the implementer left the code and named a criterion instead.
  assert.deepEqual(designCheckStep({ role: 'frontend', files: [], hasPrototype: true, afterDesignRound: true }), { action: 'check' });
  assert.deepEqual(designCheckStep({ role: 'frontend', files: ['e2e/company.test.mjs'], hasPrototype: true, afterDesignRound: true }), { action: 'check' });
  assert.equal(designCheckStep({ role: 'frontend', files: [], hasPrototype: false, afterDesignRound: true }).action, 'publish');
  assert.equal(designCheckStep({ role: 'backend', files: [], hasPrototype: true, afterDesignRound: true }).action, 'publish');
  assert.deepEqual(webFiles([...web, 'apps/api/src/main.ts']), ['apps/web/src/screens/company-new/texts.ts']);
});

test('the answer is read with the review\'s parser and score', () => {
  const result = designResult(FAIL);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.score, 0.4); // 1 - 0.50 - 0.10
  assert.deepEqual(result.counts, { critical: 1, nitNow: 1, nit: 0, suggestion: 0 });
  assert.deepEqual(result.screens, ['A0-dobavi-klient--po-eik.png', 'A0-dobavi-klient--eik-namerena.png']);
  assert.equal(result.findings.length, 2);
  const found = parseFinding(result.findings[0]);
  assert.equal(found.dimension, 'design');
  assert.equal(found.path, 'apps/web/src/screens/company-new/company-new-screen.tsx');
  assert.equal(found.line, 63);
  assert.equal(findingParts(found.text).evidence, 'A0-dobavi-klient--eik-namerena.png.');
  const pass = designResult(PASS);
  assert.equal(pass.verdict, 'PASS');
  assert.equal(pass.score, 0.95);
  // A few lines of the session's own words before the verdict line do not hide it (the dry run on INV-82 wrote some).
  assert.equal(designResult(`Сверих екрана с прототипа.\n\n${FAIL}\n\nRESULT: DONE`).score, 0.4);
});

test('a text that is no answer gives null; a FAIL without a readable finding still fails', () => {
  assert.equal(designResult(''), null);
  assert.equal(designResult('API Error: 529 overloaded'), null);
  assert.equal(designResult('Verdict: FAIL\n\nнещо не е наред').verdict, 'FAIL');
  // The reviewer's word PASS does not pass a critical finding.
  assert.equal(designResult(FAIL.replace('Verdict: FAIL', 'Verdict: PASS')).verdict, 'FAIL');
  // The verdict line is read by the review's own verdictOf; a QUESTION, which the check does not have, never stops it.
  assert.equal(verdictOf('**verdict:** fail'), 'FAIL');
  assert.equal(designResult('verdict: fail').verdict, 'FAIL');
  assert.equal(designResult('Verdict: QUESTION\n\nFindings\nnone').verdict, 'PASS');
});

test('nits alone send the work back once, as in the review', () => {
  const nits = `Verdict: PASS\n\nScreens: A1-tablo.png\n\nFindings\n${'- nit [design] apps/web/a.tsx:1 - текст. Fix: друг. Evidence: A1-tablo.png.\n'.repeat(4)}`;
  assert.equal(designResult(nits).verdict, 'FAIL'); // 0.80 < 0.85
  assert.equal(designResult(nits, { rounds: 1 }).verdict, 'PASS');
});

test('the pictures come from the Screens line only; "none" gives no picture', () => {
  assert.deepEqual(designScreens('Screens: phone/A2-mesecat--prazna-firma.png, A1-tablo.png, A1-tablo.png'), ['phone/A2-mesecat--prazna-firma.png', 'A1-tablo.png']);
  assert.deepEqual(designScreens('Verdict: PASS\n\nScreens: none - прототипът няма екран за номерацията\n\nFindings\nnone'), []);
  assert.deepEqual(designScreens('- nit [design] a.tsx:1 - x. Evidence: A1-tablo.png.'), []);
});

test('a FAIL goes back to the implementer at most twice, then the PR opens with the open findings', () => {
  assert.equal(MAX_DESIGN_ROUNDS, 2);
  const first = designStep({ result: designResult(FAIL), rounds: 0, review: FAIL });
  assert.equal(first.action, 'fix');
  assert.equal(first.round, 1);
  assert.match(first.message, /^Design round 1 of 2/);
  assert.ok(first.message.includes(FAIL), 'the implementer gets the whole review');
  // The open findings are kept while the round runs, so a round that changes nothing still leaves them written.
  assert.equal(first.note.status, 'open');
  assert.equal(designStep({ result: designResult(FAIL, { rounds: 1 }), rounds: 1, review: FAIL }).round, 2);
  const last = designStep({ result: designResult(FAIL, { rounds: 2 }), rounds: 2, review: FAIL });
  assert.equal(last.action, 'publish');
  assert.equal(last.note.status, 'open');
  assert.equal(last.note.findings.length, 2);
  assert.equal(last.message, undefined);
});

test('a PASS and an unreadable answer both go on to the push; neither waits for anybody', () => {
  const pass = designStep({ result: designResult(PASS), rounds: 0 });
  assert.equal(pass.action, 'publish');
  assert.equal(pass.note.status, 'pass');
  assert.deepEqual(designStep({ result: null, rounds: 0 }), { action: 'publish', note: { status: 'unread' } });
});

test('the design round\'s message keeps the task above the prototype and the theme above literal values', () => {
  const message = designFixMessage({ round: 2, review: FAIL });
  assert.match(message, /the task wins/);
  assert.match(message, /never copy a literal value from the prototype/);
  assert.match(message, /RESULT: TEST_WRONG/);
  assert.match(message, /RESULT: DONE\.$/);
  assert.match(message, /does not wait for Yoan/);
  const again = designRecheckMessage({ review: FAIL, report: 'Резултатът е карта под полето.' });
  assert.ok(again.includes(FAIL) && again.includes('Резултатът е карта под полето.'));
  assert.match(again, /do not write one again in new words/);
});

test('the PR description gets one line on PASS', () => {
  const section = designSection(designStep({ result: designResult(PASS.replace(/\n- nit.*/, '\nnone')), rounds: 0 }).note);
  assert.ok(section.includes('\nДизайн: сверено с прототипа (1 екран: A1-tablo.png), оценка 1,00\n'));
  assert.ok(!section.includes(DESIGN_OPEN_HEADING));
  const two = designSection({ status: 'pass', score: 0.9, screens: ['A0-a.png', 'A0-b.png'], findings: [] });
  assert.ok(two.includes('Дизайн: сверено с прототипа (2 екрана: A0-a.png, A0-b.png), оценка 0,90'));
  // The nits a PASS leaves are kept, folded.
  const withNit = designSection(designStep({ result: designResult(PASS), rounds: 0 }).note);
  assert.ok(withNit.includes('<summary>Дизайн: приети дребни бележки (1)</summary>'));
  // A screen the prototype does not have says so instead of a count.
  assert.ok(designSection({ status: 'pass', score: 1, screens: [], findings: [] }).includes('Дизайн: сверено с прототипа (прототипът няма такъв екран; '));
});

test('the PR description gets the open findings under their heading on FAIL, each still a finding line', () => {
  const section = designSection(designStep({ result: designResult(FAIL, { rounds: 2 }), rounds: 2 }).note);
  assert.ok(section.includes('## Дизайн: отворени бележки'));
  assert.ok(section.includes('оценка 0,40 след 2 от 2 дизайн кръга'));
  const findings = section.split('\n').map(parseFinding).filter(Boolean);
  assert.equal(findings.length, 2);
  assert.ok(findings.every((f) => f.dimension === 'design'));
  assert.ok(designSection({ status: 'unread' }).includes('не даде четим резултат'));
  assert.equal(designSection(undefined), '');
});

test('the design part of the description is replaced by a later check, and goes before the Linear line in an older PR', () => {
  const open = designSection({ status: 'open', score: 0.4, screens: ['A1-tablo.png'], findings: ['- critical [design] a.tsx:1 - x. Fix: y. Evidence: A1-tablo.png.'], rounds: 2 });
  const pass = designSection({ status: 'pass', score: 1, screens: ['A1-tablo.png'], findings: [] });
  const body = `## Задачата\n\nтекст\n\n## Какво е направено\n\nрезюме\n\n## Тестове (test-author)\n\nв commit abc\n\n${open}\n\n<details>\n<summary>Правила на ролята: frontend</summary>\n</details>\n\nLinear: INV-82`;
  const next = withDesignSection(body, pass);
  assert.ok(!next.includes(DESIGN_OPEN_HEADING) && next.includes('Дизайн: сверено с прототипа'));
  assert.ok(next.startsWith('## Задачата\n\nтекст') && next.endsWith('Linear: INV-82'));
  assert.equal(next.match(/<!-- design-check -->/g).length, 1);
  assert.equal(withDesignSection(next, pass), null, 'the same part edits nothing');
  const old = withDesignSection('## Задачата\n\nтекст\n\nLinear: INV-82\n', pass);
  assert.ok(old.indexOf('Дизайн: сверено') < old.indexOf('Linear: INV-82'));
  assert.ok(withDesignSection('без ред за Linear', pass).endsWith(`${pass}\n`));
  assert.equal(withDesignSection(body, ''), null);
});

test('the session is the role design-reviewer with read-only tools and the knowledge folder', () => {
  assert.equal(DESIGN_ROLE, 'design-reviewer');
  assert.deepEqual([...DESIGN_TOOLS], ['Read', 'Grep', 'Glob']);
  const args = sessionArgs({ role: DESIGN_ROLE, prompt: 'p', pluginDir: '/plugin', sandboxFile: '/sandbox.json', sessionId: 'id', budget: 3, tools: [...DESIGN_TOOLS], addDirs: ['/k'] });
  assert.equal(args[args.indexOf('--agent') + 1], 'invoicely-agents:design-reviewer');
  assert.deepEqual(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--allowedTools') + 4), ['Read', 'Grep', 'Glob']);
  assert.equal(args[args.indexOf('--settings') + 1], '/sandbox.json');
  assert.equal(args[args.indexOf('--add-dir') + 1], '/k');
  assert.equal(sessionModel({ role: DESIGN_ROLE, round: 5 }), null);
});

test('the agent file reads only, names the sources\' order and the finding format; the prompt has no blank left', () => {
  const agent = read('agents/design-reviewer.md');
  assert.match(agent, /^name: design-reviewer$/m);
  assert.match(agent, /^tools: Read, Grep, Glob$/m);
  for (const part of ['<role>', '<context>', '<inputs>', '<output>', '<rules>', '<ask_or_stop>', '<done>', '<examples>']) assert.ok(agent.includes(part), part);
  for (const text of ['prototype/screens/INDEX.md', 'prototype/sketches/flow-sketches.md', 'NOT in v1', 'the task wins', 'Screens:', '[design]', 'Fix:', 'Evidence:']) assert.ok(agent.includes(text), text);
  // The example's findings are read by the same parser the runner uses.
  const good = /<example name="good">[\s\S]*?<\/example>/.exec(agent)[0];
  const result = designResult(/<response>([\s\S]*?)<\/response>/.exec(good)[1]);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.screens.length, 3);
  assert.ok(result.findings.map(parseFinding).every((f) => f.dimension === 'design' && f.path && f.line && findingParts(f.text).fix && findingParts(f.text).evidence));
  const prompt = fillTemplate(read('factory/prompts/design-reviewer.md'), { ISSUE: 'INV-1', TASK: 't', DOCUMENTS: '', WT: '/wt', REPO: 'invoicely', BRANCH: 'b', TESTS: '', FILES: 'apps/web/a.tsx' });
  assert.ok(!/\{[A-Z_]+\}/.test(prompt), 'every blank of the prompt is filled');
  assert.match(prompt, /RESULT: DONE\s*$/);
});

test('the reviewer in CI is told about the line and the open findings in the PR description', () => {
  const reviewer = read('agents/reviewer.md');
  assert.ok(reviewer.includes('Дизайн: отворени бележки'));
  assert.ok(reviewer.includes('Дизайн: сверено с прототипа'));
  assert.match(reviewer, /Take each one as a finding of your own/);
});

test('the runner runs the step between the implementer and the push, and the role is named where roles are listed', () => {
  const factory = read('factory/factory.mjs');
  assert.match(factory, /task\.stage === 'design'\) await stepDesign\(task\)/);
  assert.match(factory, /runSession\(task, DESIGN_ROLE, wt, DESIGN_BUDGET_USD, \{ tools: \[\.\.\.DESIGN_TOOLS\], savedDocuments: true, neverAsk: true/);
  assert.match(factory, /gate\.action === 'ask' && opts\.neverAsk\) return \{ status: 'unstartable'/, 'a design session that cannot start does not ask Yoan');
  assert.match(factory, /afterDesignRound: designRound/, 'a design round is always checked again');
  const step = factory.slice(factory.indexOf('async function stepDesign'), factory.indexOf('// A conflict with main the implementer\'s session left'));
  assert.ok(!step.includes('askYoan'), 'the design step never asks Yoan');
  assert.match(step, /role: DESIGN_ROLE, status: 'design'/, 'the verdict is in the ledger');
  assert.match(factory, /designSection\(task\.designNote\)/);
  assert.ok(read('.claude-plugin/plugin.json').includes('design-reviewer'));
  assert.ok(read('README.md').includes('design-reviewer'));
  // The role has no entry in the role guard's policy, so the hook refuses every write of its session.
  assert.ok(!/^design-reviewer:/m.test(read('policies/role-guard.yaml')));
});
