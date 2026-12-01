// INV-103: the agents work by role, frontend or backend, with separate rules for writing and for review.
//
// Contract (the task's Agent notes propose factory/role-rules.mjs with pure functions roleOf, rulesFor, outOfBounds;
// the rest is set by test-author):
// factory/role-rules.mjs
//   roleOf(labels) -> 'frontend' | 'backend' | 'both' | null
//     labels: the label names of the Linear issue, any case ("Frontend" counts as frontend, К8);
//     'both' when it has both labels (К3), null when it has neither (К2).
//   roleGate(role) -> { action: 'run' } | { action: 'stop', comment: string }
//     role: roleOf's result. 'both' gives 'stop' with the comment for the task (К3); every other role gives 'run'.
//   rulesFor(role) -> string   the full text of factory/prompts/rules-<role>.md; '' for null (К1, К2).
//   rolePrompt(prompt, role) -> string
//     the session prompt (the filled factory/prompts/<role>.md) with the whole rules file of the role added;
//     exactly `prompt` for null (К1, К2).
//   prRoleSection(role) -> string
//     the collapsed "Правила на ролята: <role>" section of the PR description with the whole rules file;
//     '' for null (К4).
//   outOfBounds(role, files) -> [{ file, severity: 'critical', message }]
//     the files of the PR outside the role's bounds (Какво правим 3), in the order given; [] for null (К5, К6).
// factory/linear-sync.mjs
//   planFromReady(...) (existing): every queue entry carries role: roleOf(its labels), as it carries ui and repo.
// factory/factory.mjs uses roleGate, rolePrompt and prRoleSection from ./role-rules.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fillTemplate } from '../lib.mjs';
import { planFromReady } from '../linear-sync.mjs';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readIf = (rel) => { try { return read(rel); } catch { return null; } };

// A missing module or export fails each test that needs it, not the whole file.
const mod = await import('../role-rules.mjs').catch((e) => ({ loadError: e }));
const fn = (name) => (...args) => {
  assert.ok(!mod.loadError, `factory/role-rules.mjs must load (INV-103 Agent notes): ${mod.loadError?.message}`);
  assert.equal(typeof mod[name], 'function', `factory/role-rules.mjs must export ${name} (INV-103)`);
  return mod[name](...args);
};
const roleOf = fn('roleOf');
const roleGate = fn('roleGate');
const rulesFor = fn('rulesFor');
const rolePrompt = fn('rolePrompt');
const prRoleSection = fn('prRoleSection');
const outOfBounds = fn('outOfBounds');

const RULES = { frontend: 'factory/prompts/rules-frontend.md', backend: 'factory/prompts/rules-backend.md' };
function rulesFile(role) {
  const text = readIf(RULES[role]);
  assert.ok(text != null, `${RULES[role]} exists (INV-103 Какво правим 1)`);
  return text;
}
// The lines of the backend file that only it has: none of them may reach a frontend prompt (and the other way round).
const ownLines = (role, other, base = '') => rulesFile(role).split('\n').map((l) => l.trim())
  .filter((l) => l.length >= 12 && !rulesFile(other).includes(l) && !base.includes(l));

// A task of M2 the way taskText gives it to the agents.
const TASK = '# INV-131: Списък с документи на фирма\n\n## Какво правим\n\nЕкранът /c/$companyId/documents за "Фючър Екс ООД" (ЕИК 204567893).\n\n' +
  '## Критерии за приемане\n\n* **К1.** Когато отворя списъка, тогава редът "Общо" е 22 118,40 € (grossCents 2211840).\n\n+++ Agent notes\n\n* ADR-001 т. 5.\n\n+++';
const VARS = { ISSUE: 'INV-131', TASK, DOCUMENTS: '', WT: '/Users/yoandimitrov/projects/invoicely/.claude/worktrees/inv-131-spisuk-dokumenti',
  REPO: 'invoicely', BRANCH: 'inv-131-spisuk-dokumenti', TESTS: 'apps/web/src/screens/document-list/document-list.test.tsx' };
const basePrompt = (sessionRole) => fillTemplate(read(`factory/prompts/${sessionRole}.md`), VARS);
const SESSION_ROLES = ['test-author', 'implementer'];

// --- К1 ---

for (const sessionRole of SESSION_ROLES) {
  test(`К1: a frontend task's ${sessionRole} prompt has the whole rules-frontend.md and nothing of rules-backend.md`, () => {
    const base = basePrompt(sessionRole);
    const prompt = rolePrompt(base, 'frontend');
    assert.ok(prompt.includes(rulesFile('frontend').trim()), 'К1: "съдържа целия rules-frontend.md"');
    assert.ok(prompt.includes(base.trim()), 'К1: the usual prompt is still all there');
    for (const line of ownLines('backend', 'frontend', base)) {
      assert.ok(!prompt.includes(line), `К1: "няма нищо от rules-backend.md": ${line}`);
    }
  });

  test(`К1: a backend task's ${sessionRole} prompt has the whole rules-backend.md and nothing of rules-frontend.md`, () => {
    const base = basePrompt(sessionRole);
    const prompt = rolePrompt(base, 'backend');
    assert.ok(prompt.includes(rulesFile('backend').trim()), 'К1: "Със backend е обратното"');
    assert.ok(prompt.includes(base.trim()));
    for (const line of ownLines('frontend', 'backend', base)) {
      assert.ok(!prompt.includes(line), `К1: nothing of rules-frontend.md: ${line}`);
    }
  });
}

test('К1: rulesFor gives the whole file of the role', () => {
  assert.equal(rulesFor('frontend'), rulesFile('frontend')); // К1: "целия rules-frontend.md"
  assert.equal(rulesFor('backend'), rulesFile('backend')); // К1
});

test('К1: runSession adds the role rules to the prompt with rolePrompt and the queue entry\'s role', () => {
  const src = read('factory/factory.mjs');
  assert.match(src, /import\s*\{[^}]*\brolePrompt\b[^}]*\}\s*from\s*['"]\.\/role-rules\.mjs['"]/, 'К1: factory.mjs imports rolePrompt from ./role-rules.mjs');
  assert.match(src, /\brolePrompt\s*\(/, 'К1: factory.mjs calls rolePrompt'); // Agent notes: the prompt is built in runSession
});

test('К1: a task with the frontend or backend label in Linear reaches the queue with its role', () => {
  const issue = (id, labels) => ({ identifier: id, title: `Задача ${id}`, gitBranchName: `yoan/${id.toLowerCase()}-x`,
    description: '## Критерии за приемане\n\n* **К1.** x', labels: { nodes: labels.map((name) => ({ name })) }, inverseRelations: { nodes: [] } });
  const { add } = planFromReady([issue('INV-131', ['frontend', 'UI']), issue('INV-132', ['backend']), issue('INV-133', [])], new Set());
  assert.deepEqual(add.map((t) => [t.issue, t.role ?? null]), [['INV-131', 'frontend'], ['INV-132', 'backend'], ['INV-133', null]]); // Agent notes: "трябва да стигнат до записа в опашката, както ui и repo"
});

// --- К2 ---

for (const sessionRole of SESSION_ROLES) {
  test(`К2: without frontend or backend the ${sessionRole} prompt is today's, character for character`, () => {
    const base = basePrompt(sessionRole);
    assert.equal(rolePrompt(base, null), base); // К2: "знак по знак"
    assert.equal(rolePrompt(base, roleOf([])), base); // К2: no labels at all
    assert.equal(rolePrompt(base, roleOf(['UI', 'invoicely-agents'])), base); // К2: other labels do not count
  });
}

test('К2: a task with neither label has no role, no rules and runs', () => {
  assert.equal(roleOf([]), null); // К2
  assert.equal(roleOf(['ui', 'invoicely-agents']), null); // К2
  assert.equal(rulesFor(null), ''); // К2
  assert.deepEqual(roleGate(null), { action: 'run' }); // Какво правим: "Задача без такъв етикет върви както сега"
});

test('К2: the prompt templates have no new placeholder for the role rules', () => {
  for (const sessionRole of SESSION_ROLES) {
    assert.doesNotMatch(read(`factory/prompts/${sessionRole}.md`), /\{ROLE[A-Z_]*\}/, `К2: ${sessionRole}.md stays as today`);
  }
});

// --- К3 ---

test('К3: a task with both labels starts no session and gets the comment of the criterion, in at most 3 lines', () => {
  const role = roleOf(['frontend', 'backend']);
  assert.equal(role, 'both'); // К3: "има и двата етикета"
  const gate = roleGate(role);
  assert.equal(gate.action, 'stop'); // К3: "runner-ът не пуска сесия"
  assert.ok(gate.comment.includes('Задачата има и frontend, и backend. Раздели я или махни единия етикет.'), gate.comment); // К3: the comment, literally
  assert.ok(gate.comment.trim().split('\n').length <= 3, 'К3: "коментар до 3 реда"');
});

test('К3: the labels in any order and case still count as both', () => {
  assert.equal(roleOf(['Backend', 'UI', 'frontend']), 'both'); // К3, К8
});

test('К3: the runner checks the role with roleGate before a session', () => {
  const src = read('factory/factory.mjs');
  assert.match(src, /import\s*\{[^}]*\broleGate\b[^}]*\}\s*from\s*['"]\.\/role-rules\.mjs['"]/, 'К3: factory.mjs imports roleGate');
  assert.match(src, /\broleGate\s*\(/, 'К3: factory.mjs calls roleGate');
});

test('К3: frontend and backend alone run', () => {
  assert.deepEqual(roleGate('frontend'), { action: 'run' }); // К1: the session starts
  assert.deepEqual(roleGate('backend'), { action: 'run' }); // К1
});

// --- К4 ---

test('К4: a frontend PR description gets a collapsed "Правила на ролята: frontend" section with the whole file', () => {
  const section = prRoleSection('frontend');
  assert.match(section, /<details>\s*<summary>[^<]*Правила на ролята: frontend[^<]*<\/summary>[\s\S]*<\/details>/); // К4: "сгънат раздел"
  assert.ok(section.includes(rulesFile('frontend').trim()), 'К4: "с целия файл"');
  for (const line of ownLines('backend', 'frontend')) assert.ok(!section.includes(line), `К4: only the frontend rules: ${line}`);
});

test('К4: a backend PR gets "Правила на ролята: backend"; a task without a role gets no section', () => {
  const section = prRoleSection('backend');
  assert.match(section, /<details>\s*<summary>[^<]*Правила на ролята: backend[^<]*<\/summary>[\s\S]*<\/details>/); // К4, Какво правим 2
  assert.ok(section.includes(rulesFile('backend').trim())); // К4
  assert.equal(prRoleSection(null), ''); // К2: as today
});

test('К4: the runner puts the section in the PR description with prRoleSection', () => {
  const src = read('factory/factory.mjs');
  assert.match(src, /import\s*\{[^}]*\bprRoleSection\b[^}]*\}\s*from\s*['"]\.\/role-rules\.mjs['"]/, 'К4: factory.mjs imports prRoleSection');
  assert.match(src, /\bprRoleSection\s*\(/, 'К4: factory.mjs calls prRoleSection');
});

test('К4: the reviewer prompt says to check every role rule and the role bounds', () => {
  const reviewer = read('agents/reviewer.md');
  assert.match(reviewer, /Правила на ролята/); // К4: the reviewer finds the section by its name
  assert.match(reviewer, /\b(every|each)\b[^.\n]*\brule/i); // К4: "да провери всяко правило"
  assert.match(reviewer, /\bbound(s|aries)?\b/i); // К4: "и границите"
  assert.match(reviewer, /outside[^.\n]*bound|bound[^.\n]*critical|critical[^.\n]*bound/i); // Какво правим 3: "critical за файл извън границите"
});

// --- К5 ---

const msgOf = (v) => v.message ?? v.reason ?? '';

test('К5: a frontend PR that changes apps/api/ or packages/db/ has a critical finding for each of those files', () => {
  const files = [
    'apps/web/src/screens/document-list/document-list-screen.tsx',
    'apps/api/src/modules/documents/documents.controller.ts',
    'e2e/document-list.spec.ts',
    'packages/db/src/schema/documents.ts',
    'README.md',
  ];
  const v = outOfBounds('frontend', files);
  assert.deepEqual(v.map((x) => x.file), ['apps/api/src/modules/documents/documents.controller.ts', 'packages/db/src/schema/documents.ts']); // К5
  assert.ok(v.every((x) => x.severity === 'critical'), 'К5: "critical за файла"');
});

test('К5: a backend PR that changes apps/web/ has a critical finding for the file', () => {
  const files = [
    'apps/api/src/modules/documents/documents.service.ts',
    'apps/api/src/modules/documents/documents.repository.ts',
    'packages/domain/money/index.ts',
    'packages/db/migrations/0007_documents_status.sql',
    'apps/web/src/shared/api/generated.ts',
    'e2e/documents-api.spec.ts',
    'README.md',
  ];
  const v = outOfBounds('backend', files);
  assert.deepEqual(v.map((x) => x.file), ['apps/web/src/shared/api/generated.ts']); // К5: "Когато PR на задача с backend променя файл в apps/web/"
  assert.equal(v[0].severity, 'critical'); // К5
});

test('К5 (Какво правим 3): a frontend PR stays in apps/web, e2e and README.md; anything else is out of bounds', () => {
  const ok = ['apps/web/src/shared/components/money-cell.tsx', 'apps/web/package.json', 'e2e/dashboard.spec.ts', 'README.md'];
  assert.deepEqual(outOfBounds('frontend', ok), []); // Какво правим 3: allowed paths
  assert.deepEqual(outOfBounds('frontend', ['packages/domain/vat/index.ts', 'factory/factory.mjs']).map((x) => x.file),
    ['packages/domain/vat/index.ts', 'factory/factory.mjs']); // Какво правим 3: "пипа само apps/web/**, e2e/** и README.md"
});

test('К5 (Какво правим 3): a backend PR stays in apps/api, packages/db, packages/domain, e2e and README.md', () => {
  const ok = ['apps/api/src/main.ts', 'packages/db/owners.ts', 'packages/domain/calendar/index.ts', 'e2e/api.spec.ts', 'README.md'];
  assert.deepEqual(outOfBounds('backend', ok), []); // Какво правим 3
  assert.deepEqual(outOfBounds('backend', ['apps/webhooks/x.ts']).map((x) => x.file), ['apps/webhooks/x.ts']); // apps/web/** is a folder, not a prefix
});

test('К5: a task without a role has no bounds', () => {
  assert.deepEqual(outOfBounds(null, ['apps/web/src/main.tsx', 'apps/api/src/main.ts', 'packages/shared/src/errors.ts']), []); // К2: as today
});

test('К5: the review gets the violations of outOfBounds', () => {
  const used = /\boutOfBounds\b/.test(read('factory/factory.mjs')) || /\boutOfBounds\b/.test(read('agents/reviewer.md'));
  assert.ok(used, 'К5: "ревюто е FAIL с critical": the runner or the reviewer uses outOfBounds');
});

// --- К6 ---

for (const role of ['frontend', 'backend']) {
  // Since 01.12.2026 a change of the contract in an api or ui task is a nit to look at, not a critical finding.
  test(`К6: a ${role} PR that changes packages/shared/ gets a nit about the contract`, () => {
    const v = outOfBounds(role, ['packages/shared/src/documents/document.schema.ts']);
    assert.equal(v.length, 1); // К6
    assert.equal(v[0].file, 'packages/shared/src/documents/document.schema.ts'); // К6
    assert.equal(v[0].severity, 'nit');
    assert.match(msgOf(v[0]), /договорът е сменен извън задача за договор/);
    assert.match(msgOf(v[0]), /pnpm contract:build/);
  });
}

// --- К7 ---

const FRONTEND_RULES = [
  ['shared/ui and shared/components only; a new shared component goes to shared/components', [/shared\/ui/, /shared\/components/]],
  ['Tailwind token classes only; no arbitrary values, no inline style, no literal colours', [/Tailwind/, /token/i, /arbitrary|w-\[13px\]/i, /inline/i, /style/, /colou?rs?/i]],
  ['data only through the generated client in shared/api; types and schemas from packages/shared', [/shared\/api/, /generated/i, /packages\/shared/]],
  ['screens built and tested against the MSW examples; loading, empty and error through PageState', [/MSW/, /PageState/, /loading/i, /empty/i, /error/i]],
  ['texts in texts.ts; amounts through MoneyCell and MoneyInput, dates through DateInput', [/texts\.ts/, /MoneyCell/, /MoneyInput/, /DateInput/]],
  ['accessibility: keyboard, visible focus, axe without serious and critical', [/keyboard/i, /focus/i, /axe/, /serious/, /critical/]],
  ['companyId only from the URL, no global store', [/companyId/, /URL|address|route/i, /global store/i]],
];
const BACKEND_RULES = [
  ['a route returns exactly the schema from packages/shared, with a test that every response passes it', [/packages\/shared/, /schema/i, /response/i, /test/i]],
  // ADR-002 §5 is more precise than the task: company data goes through withCompanyTx (withWorkspaceTx is for workspace actions).
  ['company data through withCompanyTx; RLS and a test that another workspace gets 403 or nothing for every new table', [/withCompanyTx/, /RLS/, /403/]],
  ['drizzle-orm and SQL only in *.repository.ts, *.queries.ts and common/db; foreign data through the owner\'s queries', [/drizzle-orm/, /\.repository\.ts/, /\.queries\.ts/, /common\/db/, /ADR-011/]],
  ['a schema change is a new migration; an old migration is never edited', [/migration/i]],
  ['a write that changes data goes to the audit and takes Idempotency-Key; an edit carries version', [/audit/i, /Idempotency-Key/, /\bversion\b/]],
  ['amounts in integer euro cents; dates by Europe/Sofia', [/cents/i, /integer/i, /Europe\/Sofia/]],
  ['errors with the codes from packages/shared, not free text', [/error/i, /code/i, /free text|free-text/i]],
];

for (const [role, rules] of [['frontend', FRONTEND_RULES], ['backend', BACKEND_RULES]]) {
  test(`К7: rules-${role}.md has each of its seven rules from "Какво правим"`, () => {
    const text = rulesFile(role);
    for (const [rule, patterns] of rules) {
      for (const p of patterns) assert.match(text, p, `К7: rules-${role}.md, rule "${rule}"`);
    }
  });

  test(`К7: rules-${role}.md is at most 60 lines, in English`, () => {
    const text = rulesFile(role);
    assert.ok(text.replace(/\n$/, '').split('\n').length <= 60, `К7: "до 60 реда", has ${text.split('\n').length}`);
    assert.doesNotMatch(text, /[А-Яа-я]/, 'Какво правим 1: "на английски"');
  });
}

// --- К8 ---

test('К8: a label written with a capital letter counts as frontend or backend', () => {
  assert.equal(roleOf(['Frontend']), 'frontend'); // К8: „Frontend“ важи като frontend
  assert.equal(roleOf(['BACKEND']), 'backend'); // К8
  assert.equal(roleOf(['frontend', 'UI']), 'frontend'); // К1
  assert.equal(roleOf(['backend']), 'backend'); // К1
});

test('К8: a Linear issue labelled "Frontend" reaches the queue as frontend', () => {
  const { add } = planFromReady([{ identifier: 'INV-134', title: 'Табло', gitBranchName: 'yoan/inv-134-tablo', description: '## Критерии за приемане\n\n* **К1.** x',
    labels: { nodes: [{ name: 'Frontend' }, { name: 'UI' }] }, inverseRelations: { nodes: [] } }], new Set());
  assert.equal(add[0].role, 'frontend'); // К8
});

// --- К9 ---

test('К9: CI runs node --test factory/test/*.test.mjs and claude plugin validate .', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /node --test factory\/test\/\*\.test\.mjs/); // К9
  assert.match(ci, /claude plugin validate \./); // К9
});
