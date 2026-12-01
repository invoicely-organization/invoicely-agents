// The role of a task (INV-103), as pure functions: the Linear label frontend or backend says which rules the
// test-author and implementer get in their prompt, which rules the reviewer checks through the PR description, and
// which files the PR may change. A task with neither label runs as before; one with both does not run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROLES = ['frontend', 'backend'];

// The paths a PR of the role may change (Какво правим 3): a folder ends with "/", a file is exact.
export const ROLE_BOUNDS = {
  frontend: ['apps/web/', 'e2e/', 'README.md'],
  backend: ['apps/api/', 'packages/db/', 'packages/domain/', 'e2e/', 'README.md'],
};
const CONTRACT = 'packages/shared/';

// 'frontend', 'backend', 'both' or null, from the issue's label names in any case.
export function roleOf(labels) {
  const names = new Set((labels ?? []).map((l) => String(l).trim().toLowerCase()));
  const found = ROLES.filter((r) => names.has(r));
  if (found.length === 2) return 'both';
  return found[0] ?? null;
}

// Whether a session may start for the role: a task with both labels goes back to Yoan with a short comment (К3).
export function roleGate(role) {
  if (role === 'both') {
    return { action: 'stop', comment: '**Чака:** Задачата има и frontend, и backend. Раздели я или махни единия етикет.\n\nПосле я върни в Ready.' };
  }
  return { action: 'run' };
}

const known = (role) => ROLES.includes(role);

// The whole rules file of the role; '' without a role.
export function rulesFor(role) {
  if (!known(role)) return '';
  return fs.readFileSync(path.join(HERE, 'prompts', `rules-${role}.md`), 'utf8');
}

// The session prompt with the role's rules after it; the prompt as it is without a role (К2).
export function rolePrompt(prompt, role) {
  const rules = rulesFor(role);
  if (!rules) return prompt;
  return `${prompt}\n\n<role_rules role="${role}">\n${rules.trim()}\n</role_rules>`;
}

const boundsText = (role) => ROLE_BOUNDS[role].map((p) => `\`${p.endsWith('/') ? `${p}**` : p}\``).join(', ');

// The collapsed section of the PR description the reviewer checks (К4); '' without a role.
export function prRoleSection(role) {
  const rules = rulesFor(role);
  if (!rules) return '';
  return [
    '<details>',
    `<summary>Правила на ролята: ${role}</summary>`,
    '',
    `Задачата е с етикет \`${role}\`. PR-ът пипа само ${boundsText(role)}; файл от другата страна (web в backend задача, api в frontend задача) е "critical". Промяна в \`packages/shared/**\` извън задача за договор е "nit": да е нужна и да е пуснат \`pnpm contract:build\`.`,
    '',
    rules.trim(),
    '',
    '</details>',
  ].join('\n');
}

const inside = (file, bound) => (bound.endsWith('/') ? file.startsWith(bound) : file === bound);

// The PR's files outside the role's bounds, in the order given, each a critical finding (К5, К6); [] without a role.
export function outOfBounds(role, files) {
  const bounds = ROLE_BOUNDS[role];
  if (!bounds) return [];
  return (files ?? [])
    .filter((file) => !bounds.some((b) => inside(file, b)))
    .map((file) => ({
      file,
      // The other side's code (web in a backend task, api in a frontend one) is critical; a change of the contract is
      // a nit to look at, since an api task often has to add an error code to it.
      severity: file.startsWith(CONTRACT) ? 'nit' : 'critical',
      message: file.startsWith(CONTRACT)
        ? 'договорът е сменен извън задача за договор: провери, че е нужно и че е пуснат pnpm contract:build'
        : `файлът е извън границите на ролята ${role}: позволени са само ${boundsText(role)}`,
    }));
}

// The violations as lines for the PR description; '' when there are none.
export function boundsFindings(violations) {
  if (!violations?.length) return '';
  return ['### Файлове извън границите на ролята', '', ...violations.map((v) => `- ${v.severity} ${v.file} - ${v.message}`)].join('\n');
}
