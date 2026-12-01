import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as gitCheck from '../git-check.mjs';
import * as lib from '../lib.mjs';

// INV-187: a conflict with main in a test file goes to test-author, and cleanly merged files are not a violation.
//
// Contract (the task names touchedFiles and the merge-main round but no new functions, so test-author sets it; the git
// functions work on the copy they are given, the lib functions are pure):
// factory/git-check.mjs
//   touchedFiles(wt, before) (existing): while a merge is in progress, a file whose content is exactly
//     `git merge-file -p <before:file> <merge-base:file> <MERGE_HEAD:file>` with exit 0 (no conflict) is not the
//     session's (Какво правим 1, К1); a change on top of that is (К2). A file still in conflict with git's own markers,
//     untouched, is not the session's either, and a conflict file the runner already settled after test-author's step
//     is not the implementer's (К5: test-author goes first, then the implementer, with no violation for either).
//   conflictKinds(wt) -> [{ file, kind }]  the unmerged files with their `git status --porcelain` code: 'UU', 'DU',
//     'UD', 'AA' (Agent notes), sorted by file.
//   conflictOwners(files, policyFile) -> { 'test-author': string[], implementer: string[] }  a file the implementer may
//     not write (decideWrite of policies/role-guard.yaml: tests, e2e/**) goes to test-author, the rest to the
//     implementer, each in the given order (Какво правим 2, К3).
//   conflictDetails(wt, files) -> [{ file, kind, branch, main, mainDiff }]  branch = `git show :2:<file>` or null when
//     the branch deleted it, main = `git show :3:<file>` or null when main deleted it, mainDiff = the diff of the file
//     from the merge base to MERGE_HEAD (what main changed) (К3, К4).
//   settleConflicts(wt) (existing, INV-186): a conflict file the agent deleted counts as resolved (git rm) (К4).
// factory/lib.mjs
//   testConflictMessage(details) -> string  test-author's message, for each of conflictDetails' entries: the file, both
//     versions and what main changed (mainDiff). For 'DU' it says in words "deleted on this branch" and "changed in
//     main", for 'UD' "changed on this branch" and "deleted in main", and asks to choose "stays deleted" (and carry
//     main's change to where the content went) or "comes back" (Какво правим 3, К4).
//   conflictTurn(owners) -> { role: 'test-author', files } | { role: 'implementer', files } | { role: null }
//     owners: conflictOwners' result for the files still unresolved; test-author first, then the implementer, then
//     nothing left: the runner commits the merge once (Какво правим 4, К5).
//   testConflictStep({ files, details = [], tries, pr, mention = '' })
//     tries < 3  -> { action: 'retry', message: testConflictMessage(details) }  test-author again
//     tries >= 3 -> { action: 'ask', body }  "БЛОК: конфликт с main в <files>" and the PR link (К6)
//     tries: the conflict messages test-author already got.
// factory/factory.mjs routes the merge-main conflicts with conflictOwners and conflictTurn, gives test-author
// testConflictStep's message, and settles test-author's files (settleConflicts) after its step.

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const POLICY = path.join(ROOT, 'policies', 'role-guard.yaml');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY_SRC = read('factory/factory.mjs');

// A namespace import, so that a missing export fails each test that needs it, not the whole file.
const need = (mod, file, name) => { assert.equal(typeof mod[name], 'function', `${file} exports ${name} (INV-187)`); return mod[name]; };
const G = (name) => (...a) => need(gitCheck, 'factory/git-check.mjs', name)(...a);
const L = (name) => (...a) => need(lib, 'factory/lib.mjs', name)(...a);
const { touchedFiles, policyViolations, unmergedFiles, mergeInProgress, settleConflicts } = gitCheck;
const conflictKinds = G('conflictKinds');
const conflictOwners = G('conflictOwners');
const conflictDetails = G('conflictDetails');
const testConflictMessage = L('testConflictMessage');
const conflictTurn = L('conflictTurn');
const testConflictStep = L('testConflictStep');

function fnBody(src, header) {
  const start = src.indexOf(header);
  assert.notEqual(start, -1, `factory.mjs has ${header}`);
  return src.slice(start, src.indexOf('\n}\n', start));
}

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const lines = (...l) => [...l, ''].join('\n');

const PR = 'https://github.com/invoicely-organization/invoicely-agents/pull/44';
const MENTION = '[@yoan](https://linear.app/invoicely-project/profiles/yoan)';

// base: the files at the merge base; branch, main: what each side wrote (null = deleted).
// Returns the copy with the merge of main open, and `before` = the branch's last commit.
function mergeRepo({ base, branch, main, name = 'inv-94-e2e-ramka-playwright' }) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'inv-187-'));
  git(dir, 'init', '-q', '-b', 'main');
  for (const [f, t] of Object.entries(base)) write(dir, f, t);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  const side = (files, msg) => {
    for (const [f, t] of Object.entries(files)) {
      if (t === null) fs.rmSync(path.join(dir, f));
      else write(dir, f, t);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', msg);
  };
  git(dir, 'checkout', '-q', '-b', name);
  side(branch, 'the task');
  git(dir, 'checkout', '-q', 'main');
  side(main, 'main moved on');
  git(dir, 'checkout', '-q', name);
  const before = git(dir, 'rev-parse', 'HEAD');
  try {
    git(dir, 'merge', '-q', '--no-edit', 'main');
  } catch {
    // a conflict is the point
  }
  return { dir, before };
}

// --- INV-94 on 01.12.2026 (Защо): e2e/login.test.mjs changed on both sides and merged cleanly,
// e2e/login-staging.test.mjs deleted on the branch and changed in main ---

const LOGIN = 'e2e/login.test.mjs';
const STAGING = 'e2e/login-staging.test.mjs';

const BASE_LOGIN = lines(
  "import { test, expect } from '@playwright/test';",
  '',
  "test('the accountant logs in', async ({ page }) => {",
  "  await page.goto('http://localhost:5173/login');",
  "  await page.getByLabel('Имейл').fill('konstantin@schetovodstvo-petrov.bg');",
  "  await page.getByRole('button', { name: 'Вход' }).click();",
  "  await expect(page).toHaveURL(/\\/invoices/);",
  '});',
  '',
  "test('a wrong password shows an error', async ({ page }) => {",
  "  await page.goto('http://localhost:5173/login');",
  "  await page.getByLabel('Парола').fill('greshna-parola');",
  "  await expect(page.getByText('Грешен имейл или парола')).toBeVisible();",
  '});',
);
// The branch (INV-94): the base URL comes from the Playwright config.
const BRANCH_LOGIN = BASE_LOGIN.replace("  await page.goto('http://localhost:5173/login');\n  await page.getByLabel('Имейл')", "  await page.goto('/login');\n  await page.getByLabel('Имейл')");
// main: another task changed the error text at the end of the file.
const MAIN_LOGIN = BASE_LOGIN.replace("'Грешен имейл или парола'", "'Грешен имейл или парола. Опитай пак.'");
// What git gives for both changes together (the file INV-94 stopped on).
const CLEAN_LOGIN = lines(
  "import { test, expect } from '@playwright/test';",
  '',
  "test('the accountant logs in', async ({ page }) => {",
  "  await page.goto('/login');",
  "  await page.getByLabel('Имейл').fill('konstantin@schetovodstvo-petrov.bg');",
  "  await page.getByRole('button', { name: 'Вход' }).click();",
  "  await expect(page).toHaveURL(/\\/invoices/);",
  '});',
  '',
  "test('a wrong password shows an error', async ({ page }) => {",
  "  await page.goto('http://localhost:5173/login');",
  "  await page.getByLabel('Парола').fill('greshna-parola');",
  "  await expect(page.getByText('Грешен имейл или парола. Опитай пак.')).toBeVisible();",
  '});',
);

const BASE_STAGING = lines(
  "import { test, expect } from '@playwright/test';",
  '',
  "test('staging answers on /health', async ({ request }) => {",
  "  const res = await request.get(process.env.STAGING_URL + '/health');",
  '  expect(res.status()).toBe(200);',
  '});',
);
const MAIN_STAGING = BASE_STAGING.replace("  expect(res.status()).toBe(200);", "  expect(res.status()).toBe(200);\n  expect(await res.json()).toMatchObject({ db: 'ok' });");

function inv94Repo() {
  const r = mergeRepo({
    base: { [LOGIN]: BASE_LOGIN, [STAGING]: BASE_STAGING, 'e2e/playwright.config.mjs': "export default { use: { baseURL: 'http://localhost:5173' } };\n" },
    // no copy of the deleted file elsewhere: git would take it for a rename and leave no DU conflict
    branch: { [LOGIN]: BRANCH_LOGIN, [STAGING]: null },
    main: { [LOGIN]: MAIN_LOGIN, [STAGING]: MAIN_STAGING },
  });
  assert.equal(mergeInProgress(r.dir), true, 'fixture: the merge stays open for the deleted/changed file');
  assert.deepEqual(unmergedFiles(r.dir), [STAGING], 'fixture: only the staging test is in conflict');
  assert.equal(fs.readFileSync(path.join(r.dir, LOGIN), 'utf8'), CLEAN_LOGIN, 'fixture: git merged e2e/login.test.mjs cleanly');
  return r;
}

const DENY_LOGIN = 'e2e/login.test.mjs matches deny "**/*.test.mjs" for implementer'; // Защо 1, verbatim

// --- К1 ---

test('К1: a test file changed on both sides and merged cleanly by git, untouched by the session, is not in touchedFiles', () => {
  const { dir, before } = inv94Repo();
  assert.ok(!touchedFiles(dir, before).includes(LOGIN), 'К1: "touchedFiles не го връща"');
  const violations = policyViolations(dir, before, 'implementer', POLICY);
  assert.ok(!violations.includes(DENY_LOGIN), `К1: "няма нарушение за implementer-а": ${violations.join('; ')}`);
  assert.ok(!violations.some((v) => v.startsWith(`${LOGIN} `)), 'К1');
});

test('К1: the same holds after the runner settled the other conflict, while the merge is still open', () => {
  const { dir, before } = inv94Repo();
  fs.rmSync(path.join(dir, STAGING)); // test-author chose "stays deleted" (К4)
  settleConflicts(dir);
  assert.equal(mergeInProgress(dir), true);
  assert.ok(!touchedFiles(dir, before).includes(LOGIN), 'К1');
  assert.ok(!policyViolations(dir, before, 'implementer', POLICY).includes(DENY_LOGIN), 'К1');
});

// --- К2 ---

test('К2: the implementer changing the cleanly merged test file after the merge is in touchedFiles and stays a violation', () => {
  const { dir, before } = inv94Repo();
  write(dir, LOGIN, CLEAN_LOGIN.replace("fill('greshna-parola')", "fill('drugo')")); // К2: "промени същия чисто слят тестов файл"
  assert.ok(touchedFiles(dir, before).includes(LOGIN), 'К2: "touchedFiles го връща"');
  assert.ok(policyViolations(dir, before, 'implementer', POLICY).includes(DENY_LOGIN), 'К2: "нарушението остава"');
});

test('К2: one line appended to the cleanly merged file is a change too', () => {
  const { dir, before } = inv94Repo();
  write(dir, LOGIN, `${CLEAN_LOGIN}// skipped on CI\n`);
  assert.ok(policyViolations(dir, before, 'implementer', POLICY).includes(DENY_LOGIN), 'К2');
});

// --- К3 ---

const XTEST = 'e2e/invoice-pdf.test.mjs'; // К3: "e2e/x.test.mjs"
const BASE_X = lines(
  "import { test, expect } from '@playwright/test';",
  '',
  "test('the invoice PDF has the number', async ({ page }) => {",
  "  await page.goto('/invoices/0000000417');",
  "  await expect(page.getByText('Фактура № 0000000417')).toBeVisible();",
  '});',
);
const BRANCH_X = BASE_X.replace("getByText('Фактура № 0000000417')", "getByText('Фактура № 0000000417 / Оригинал')");
const MAIN_X = BASE_X.replace("getByText('Фактура № 0000000417')", "getByText('ФАКТУРА № 0000000417')");

const CODE = 'factory/invoice-pdf.mjs';
const BASE_CODE = "export const title = (n) => `Фактура № ${n}`;\n";
const BRANCH_CODE = "export const title = (n) => `Фактура № ${n} / Оригинал`;\n";
const MAIN_CODE = "export const title = (n) => `ФАКТУРА № ${n}`;\n";

test('К3: a conflict in an e2e test file goes to test-author, not to the implementer', () => {
  const { dir } = mergeRepo({ base: { [XTEST]: BASE_X }, branch: { [XTEST]: BRANCH_X }, main: { [XTEST]: MAIN_X }, name: 'inv-120-pdf' });
  assert.deepEqual(unmergedFiles(dir), [XTEST]);
  assert.deepEqual(conflictKinds(dir), [{ file: XTEST, kind: 'UU' }]); // Agent notes: UU, changed on both sides
  const owners = conflictOwners(unmergedFiles(dir), POLICY);
  assert.deepEqual(owners['test-author'], [XTEST]); // К3: "runner-ът пуска test-author"
  assert.deepEqual(owners.implementer, []); // К3: "implementer-ът не получава този файл"
  assert.deepEqual(conflictTurn(owners), { role: 'test-author', files: [XTEST] }); // К3
});

test('К3: test-author\'s message names the file and carries both versions and what main changed', () => {
  const { dir } = mergeRepo({ base: { [XTEST]: BASE_X }, branch: { [XTEST]: BRANCH_X }, main: { [XTEST]: MAIN_X }, name: 'inv-120-pdf' });
  const details = conflictDetails(dir, [XTEST]);
  assert.equal(details.length, 1);
  assert.equal(details[0].file, XTEST);
  assert.equal(details[0].kind, 'UU');
  assert.equal(details[0].branch.trimEnd(), BRANCH_X.trimEnd()); // Agent notes: the branch's version
  assert.equal(details[0].main.trimEnd(), MAIN_X.trimEnd()); // Agent notes: main's version
  assert.ok(details[0].mainDiff.includes("+  await expect(page.getByText('ФАКТУРА № 0000000417')).toBeVisible();"), `Какво правим 2: what main changed\n${details[0].mainDiff}`);
  assert.ok(details[0].mainDiff.includes("-  await expect(page.getByText('Фактура № 0000000417')).toBeVisible();"), 'Какво правим 2');
  const message = testConflictMessage(details);
  assert.ok(message.includes(XTEST), 'К3: "назовава файла"');
  assert.ok(message.includes(BRANCH_X.trimEnd()), 'К3: "носи двете версии": the branch');
  assert.ok(message.includes(MAIN_X.trimEnd()), 'К3: "носи двете версии": main');
  assert.ok(message.includes("+  await expect(page.getByText('ФАКТУРА № 0000000417')).toBeVisible();"), 'Какво правим 2: "казва какво се е сменило в main"');
});

test('К3: factory.mjs splits the conflicts of the merge with main by role and gives test-author its own message', () => {
  assert.match(FACTORY_SRC, /\bconflictOwners\s*\(/, 'К3: factory.mjs splits the conflict files with conflictOwners');
  assert.match(FACTORY_SRC, /\bconflictTurn\s*\(/, 'К3: factory.mjs decides who goes next with conflictTurn');
  assert.match(FACTORY_SRC, /\bconflictDetails\s*\(/, 'К3: factory.mjs reads both versions and main\'s diff');
  assert.match(FACTORY_SRC, /\btestConflictStep\s*\(/, 'К3: test-author gets testConflictStep\'s message');
});

// --- К4 ---

test('К4: a file deleted on the branch and changed in main is a DU conflict that goes to test-author', () => {
  const { dir } = inv94Repo();
  assert.deepEqual(conflictKinds(dir), [{ file: STAGING, kind: 'DU' }]); // Agent notes: DU
  assert.deepEqual(conflictOwners([STAGING], POLICY), { 'test-author': [STAGING], implementer: [] }); // Защо 2
  const [d] = conflictDetails(dir, [STAGING]);
  assert.equal(d.kind, 'DU');
  assert.equal(d.branch, null); // К4: deleted on the branch
  assert.equal(d.main.trimEnd(), MAIN_STAGING.trimEnd()); // К4: changed in main
  assert.ok(d.mainDiff.includes("+  expect(await res.json()).toMatchObject({ db: 'ok' });"), `К4: "диффа на промяната в main"\n${d.mainDiff}`);
});

test('К4: the message says in words who deleted and who changed the file, carries main\'s diff and asks to choose', () => {
  const { dir } = inv94Repo();
  const message = testConflictMessage(conflictDetails(dir, [STAGING]));
  assert.ok(message.includes(STAGING), 'К4');
  assert.match(message, /deleted on this branch/i, 'К4: "казва това с думи": the branch deleted it');
  assert.match(message, /changed in main/i, 'К4: main changed it');
  assert.ok(message.includes("+  expect(await res.json()).toMatchObject({ db: 'ok' });"), 'К4: "носи диффа на промяната в main"');
  assert.match(message, /stays deleted/i, 'К4: "остава изтрит"');
  assert.match(message, /comes back/i, 'К4: "връща се"');
  assert.doesNotMatch(message, /<<<<<<<|>>>>>>>/, 'Какво правим 3: words, not markers');
});

test('К4: the other way round (changed on the branch, deleted in main) is said in words too', () => {
  const message = testConflictMessage([{ file: STAGING, kind: 'UD', branch: MAIN_STAGING, main: null, mainDiff: `diff --git a/${STAGING} b/${STAGING}\ndeleted file mode 100644\n` }]);
  assert.match(message, /changed on this branch/i, 'Какво правим 3: "коя страна го е сменила"');
  assert.match(message, /deleted in main/i, 'Какво правим 3: "коя страна е изтрила файла"');
  assert.match(message, /stays deleted/i, 'Какво правим 3');
  assert.match(message, /comes back/i, 'Какво правим 3');
});

test('К4: when test-author deletes the file, the runner takes the conflict as resolved', () => {
  const { dir } = inv94Repo();
  fs.rmSync(path.join(dir, STAGING)); // К4: "агентът изтрие файла"
  const settled = settleConflicts(dir);
  assert.deepEqual(settled.resolved, [STAGING]); // К4: "runner-ът го приема за решен"
  assert.deepEqual(settled.unresolved, []);
  assert.deepEqual(unmergedFiles(dir), [], 'К4');
  git(dir, 'commit', '-q', '--no-edit');
  assert.equal(mergeInProgress(dir), false, 'К4: the merge commits');
  assert.throws(() => git(dir, 'cat-file', '-e', `HEAD:${STAGING}`), 'К4: "остава изтрит"');
  assert.equal(git(dir, 'show', `HEAD:${LOGIN}`) + '\n', CLEAN_LOGIN, 'К1: the clean merge is what is committed');
});

test('К4: when test-author brings the file back, it is resolved too', () => {
  const { dir } = inv94Repo();
  write(dir, STAGING, MAIN_STAGING); // "връща се"
  const settled = settleConflicts(dir);
  assert.deepEqual(settled.resolved, [STAGING]);
  assert.deepEqual(unmergedFiles(dir), []);
});

// --- К5 ---

const RESOLVED_X = BASE_X.replace("getByText('Фактура № 0000000417')", "getByText('ФАКТУРА № 0000000417 / Оригинал')");
const RESOLVED_CODE = "export const title = (n) => `ФАКТУРА № ${n} / Оригинал`;\n";

function bothRepo() {
  const r = mergeRepo({
    base: { [XTEST]: BASE_X, [CODE]: BASE_CODE },
    branch: { [XTEST]: BRANCH_X, [CODE]: BRANCH_CODE },
    main: { [XTEST]: MAIN_X, [CODE]: MAIN_CODE },
    name: 'inv-120-pdf',
  });
  assert.deepEqual(unmergedFiles(r.dir), [CODE, XTEST].sort());
  return r;
}

test('К5: with a conflict in a test file and in a code file, test-author goes first, then the implementer, then one merge commit', () => {
  const { dir, before } = bothRepo();
  const owners = conflictOwners(unmergedFiles(dir), POLICY);
  assert.deepEqual(owners, { 'test-author': [XTEST], implementer: [CODE] }); // К5
  assert.deepEqual(conflictTurn(owners), { role: 'test-author', files: [XTEST] }); // К5: "първо върви test-author"

  // test-author resolves its file; the code file still has git's markers, untouched.
  write(dir, XTEST, RESOLVED_X);
  assert.deepEqual(policyViolations(dir, before, 'test-author', POLICY), [], 'К5: git\'s markers in the code file are not test-author\'s');
  const afterTests = settleConflicts(dir);
  assert.deepEqual(afterTests.resolved, [XTEST]);
  assert.deepEqual(afterTests.unresolved, [CODE]);
  assert.equal(mergeInProgress(dir), true, 'К5: no commit yet');
  assert.deepEqual(conflictTurn(conflictOwners(afterTests.unresolved, POLICY)), { role: 'implementer', files: [CODE] }); // К5: "после implementer-ът"

  // the implementer resolves the code file.
  write(dir, CODE, RESOLVED_CODE);
  assert.deepEqual(policyViolations(dir, before, 'implementer', POLICY), [], 'К5: test-author\'s resolved file is not the implementer\'s');
  const afterCode = settleConflicts(dir);
  assert.deepEqual(afterCode.unresolved, []);
  assert.deepEqual(conflictTurn(conflictOwners(afterCode.unresolved, POLICY)), { role: null }); // К5: nothing left

  git(dir, 'commit', '-q', '--no-edit');
  const parents = git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
  assert.equal(parents.length, 3, 'К5: "сливането се записва с един commit"');
  assert.equal(parents[1], before, 'К5: one commit on top of the branch');
  assert.equal(git(dir, 'show', `HEAD:${XTEST}`) + '\n', RESOLVED_X, 'К5: test-author\'s resolution');
  assert.equal(git(dir, 'show', `HEAD:${CODE}`) + '\n', RESOLVED_CODE, 'К5: the implementer\'s resolution');
});

test('К5: the implementer changing test-author\'s resolved file afterwards is still a violation', () => {
  const { dir, before } = bothRepo();
  write(dir, XTEST, RESOLVED_X);
  settleConflicts(dir);
  write(dir, CODE, RESOLVED_CODE);
  write(dir, XTEST, RESOLVED_X.replace('/invoices/0000000417', '/invoices/0000000418'));
  assert.deepEqual(policyViolations(dir, before, 'implementer', POLICY), [`${XTEST} matches deny "**/*.test.mjs" for implementer`]); // К2, Agent notes: the role guard stays
});

test('К5: the order holds for the owners in any order of the files', () => {
  assert.deepEqual(conflictTurn({ 'test-author': [], implementer: [CODE] }), { role: 'implementer', files: [CODE] }); // Какво правим 4
  assert.deepEqual(conflictTurn({ 'test-author': [XTEST, LOGIN], implementer: [CODE] }), { role: 'test-author', files: [XTEST, LOGIN] }); // К5
  assert.deepEqual(conflictTurn({ 'test-author': [], implementer: [] }), { role: null }); // К5
});

test('К5: stepTests settles test-author\'s conflict files and does not commit while a merge with main is open', () => {
  const body = fnBody(FACTORY_SRC, 'async function stepTests(');
  assert.match(body, /\bsettleConflicts\s*\(/, 'К4, К5: test-author\'s resolved files are staged by the runner');
  assert.match(body, /\bmergeInProgress\s*\(/, 'К5: stepTests knows a merge of main is open (one commit at the end)');
});

// --- К6 ---

test('К6: test-author gets the conflict back while it has tried fewer than 3 times', () => {
  const details = [{ file: XTEST, kind: 'UU', branch: BRANCH_X, main: MAIN_X, mainDiff: '' }];
  for (const tries of [0, 1, 2]) {
    const step = testConflictStep({ files: [XTEST], details, tries, pr: PR, mention: MENTION });
    assert.equal(step.action, 'retry', `К6: try ${tries + 1} of 3`);
    assert.equal(step.message, testConflictMessage(details));
    assert.equal(step.body, undefined, 'nothing for Yoan yet');
  }
});

test('К6: after 3 tries the task goes to "Чака Йоан" with "БЛОК: конфликт с main в <files>" and the PR link', () => {
  const step = testConflictStep({ files: [XTEST], details: [], tries: 3, pr: PR, mention: MENTION });
  assert.equal(step.action, 'ask'); // К6: "Чака Йоан"
  assert.ok(step.body.includes(`БЛОК: конфликт с main в ${XTEST}`), `К6:\n${step.body}`);
  assert.ok(step.body.includes(PR), 'К6: "линк към PR-а"');
  const two = testConflictStep({ files: [XTEST, STAGING], tries: 4, pr: PR, mention: MENTION });
  assert.equal(two.action, 'ask');
  assert.ok(two.body.includes('БЛОК: конфликт с main в ') && two.body.includes(XTEST) && two.body.includes(STAGING), 'К6: every file');
});

// --- К7 ---

test('К7: CI runs node --test factory/test/*.test.mjs, the old tests and these', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // К7
});
