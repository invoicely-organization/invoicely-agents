// INV-93: the agents know the new sections of a task (the INV-82 template).
// The unit is the text of five instruction files; the tests check the words the criteria name, not the wording around them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

// INV-93 "Какво правим" table: the five instruction files.
const TEST_AUTHOR = ['factory/prompts/test-author.md', 'agents/test-author.md'];
const IMPLEMENTER = ['factory/prompts/implementer.md', 'agents/implementer.md'];
const REVIEWER = 'agents/reviewer.md';
const FIVE = [...TEST_AUTHOR, ...IMPLEMENTER, REVIEWER];

// INV-82 template / INV-93 "Защо": the seven sections, by their headings.
const SEVEN = ['Защо', 'Какво правим', 'Извън обхвата', 'Критерии за приемане', 'Как проверявам на staging', 'Готово е, когато', 'Agent notes'];

const lines = (text) => text.split('\n');
// "Как проверявам" as the old section, not as the start of "Как проверявам на staging".
const OLD_CHECKS = /Как проверявам(?! на staging)/;
const NEGATION = /\b(not|never|no|don't|do not|nothing|outside)\b|(^|[^а-яё])не([^а-яё]|$)|нищо/iu; // Cyrillic is not \w, so "не" is bounded by hand

// --- К1: test-author ---

for (const file of TEST_AUTHOR) {
  test(`К1: ${file} names "Критерии за приемане" and "Как проверявам на staging" as the source of the tests`, () => {
    const text = read(file);
    assert.ok(text.includes('Критерии за приемане'), 'names "Критерии за приемане"'); // К1
    assert.ok(text.includes('Как проверявам на staging'), 'names "Как проверявам на staging"'); // К1
  });

  test(`К1: ${file} asks for at least one test per К, with its number in the test name`, () => {
    const text = read(file);
    assert.match(text, /К\d/, 'refers to criteria by their К number (К1, К2, ...)'); // К1: "с номера му в името"; table: the example with a criterion number stays
  });
}

// --- К2: implementer ---

for (const file of IMPLEMENTER) {
  test(`К2: ${file} names all seven sections of the task`, () => {
    const text = read(file);
    const missing = SEVEN.filter((s) => !text.includes(s));
    assert.deepEqual(missing, [], `${file} misses sections`); // К2: всичките седем раздела
  });

  test(`К2: ${file} says that nothing from "Извън обхвата" is done`, () => {
    const outOfScope = lines(read(file)).filter((l) => l.includes('Извън обхвата'));
    assert.ok(outOfScope.some((l) => NEGATION.test(l)), `a line with "Извън обхвата" says it is not done:\n${outOfScope.join('\n')}`); // К2: "Извън обхвата" не се прави
  });
}

// --- К3: reviewer ---

test('К3: agents/reviewer.md names the criteria and marks each К "изпълнен", "не" or "не може да се каже"', () => {
  const text = read(REVIEWER);
  assert.ok(text.includes('Критерии за приемане'), 'names "Критерии за приемане"'); // К3; table row agents/reviewer.md
  assert.match(text, /К\d/, 'refers to criteria by their К number'); // К3: всеки К поотделно
  for (const mark of ['изпълнен', 'не може да се каже']) {
    assert.ok(text.includes(mark), `the mark "${mark}"`); // table row agents/reviewer.md: „изпълнен“, „не“ или „не може да се каже“
  }
});

test('К3: agents/reviewer.md makes a change to anything in "Извън обхвата" a finding', () => {
  const text = read(REVIEWER);
  assert.ok(text.includes('Извън обхвата'), 'names "Извън обхвата"'); // К3
  const outOfScope = lines(text).filter((l) => l.includes('Извън обхвата'));
  assert.ok(outOfScope.some((l) => /finding|remark|comment|забележ|request changes|FAIL/i.test(l)),
    `a line with "Извън обхвата" makes a change there a finding:\n${outOfScope.join('\n')}`); // К3: забележка за промяна по нещо от „Извън обхвата“
});

// --- К4: the old description is gone ---

for (const file of FIVE) {
  test(`К4: ${file} no longer describes the task as "Какво, Как проверявам, Agent notes"`, () => {
    const hits = lines(read(file)).map((l, i) => [i + 1, l]).filter(([, l]) => l.includes('Какво, Как проверявам, Agent notes'));
    assert.deepEqual(hits, []); // К4: grep -n "Какво, Как проверявам, Agent notes" finds nothing
  });
}

// --- К5: old tasks keep working ---

for (const file of FIVE) {
  test(`К5: ${file} says that without "Критерии за приемане" the criteria are the steps in "Как проверявам"`, () => {
    const both = lines(read(file)).filter((l) => l.includes('Критерии за приемане') && OLD_CHECKS.test(l));
    assert.ok(both.length > 0, `a line naming "Критерии за приемане" and the old "Как проверявам" as the fallback`); // К5
  });
}
