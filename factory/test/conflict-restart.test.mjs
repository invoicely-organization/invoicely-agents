import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as gitCheck from '../git-check.mjs';
import * as lib from '../lib.mjs';
import * as linearSync from '../linear-sync.mjs';

// INV-186: the runner does not stop for a conflict with main, for its own restart, or for more than 50 tasks in Ready,
// and takes Yoan's answers on every round.
//
// Contract (the task names the code to change but no new functions, so test-author sets it; all pure except the git
// functions, which work on the copy they are given):
// factory/git-check.mjs
//   hasConflictMarkers(text) -> boolean  true when a line starts with '<<<<<<<', '=======' or '>>>>>>>' (Какво правим 1).
//   settleConflicts(wt) -> { resolved: string[], unresolved: string[] }  for the unmerged files of the open merge:
//     a file without markers is staged (git add) and listed in resolved, one with markers stays unmerged and is listed
//     in unresolved (К10, К11). stepCode calls it before its conflict check and before commitAll.
//   conflictSides(wt, files) -> [{ file, branch, main }]  the two versions of each file in conflict:
//     branch = `git show :2:<file>`, main = `git show :3:<file>` (Agent notes) (К2).
// factory/lib.mjs
//   MAX_CONFLICT_TRIES = 3  the conflict messages the same session gets (Какво правим 1: "до 3 опита").
//   conflictMessage(files) -> string  the message about the conflict only: the files, keep both sides, remove the
//     markers, do not revert or remove other files; never "Put them back", "git checkout" or "delete" (К1).
//   guardMessage({ violations, conflicts }) -> string  what the same session gets after a step: guardFailed's message
//     for the files outside the role (as today), and conflictMessage(conflicts) as a separate sentence; with no
//     violations it is conflictMessage(conflicts) alone (К1, К4).
//   conflictStep({ files, tries, fresh = false, sides = [], pr, mention = '' }) -> what the runner does with a conflict
//     still unresolved after a session:
//       tries < 3                -> { action: 'retry', message: conflictMessage(files) }   the same session (К1)
//       tries >= 3, not fresh    -> { action: 'fresh', message: freshConflictMessage(sides) } after the runner merged main
//                                   again: a new implementer session, not "Чака Йоан" (К2)
//       fresh (the new session left the conflict too) -> { action: 'ask', body }  "БЛОК: конфликт с main в <files>"
//                                   and the PR link (К3)
//     tries: the conflict messages already sent to the same session.
//   freshConflictMessage(sides) -> string  carries, for each file, its name and both versions (К2).
//   RESTART_WAIT_MS = 300000  (Какво правим 2: "най-много 5 минути")
//   restartStep({ wantedSince, now, running }) -> what runQueue does when factory/ changed in main (К5):
//       wantedSince null                          -> { action: 'run' }
//       running > 0 and now - wantedSince < 5 min -> { action: 'drain' }  no new sessions
//       running == 0, or 5 min passed             -> { action: 'restart', stop: <sessions to stop>, line }
//                                                    line, when stop > 0: 'restart: <stop> sessions stopped after 5 min'
//     wantedSince and now: ms or Date.
//   interruptedItem(item, message) -> the queue item of a session stopped for the restart: the same stage, sessions
//     and branch, with `message` (CONTINUE in factory.mjs) for its session after the restart (К6).
//   answerFirst(queue, issue) -> the queue with the item of `issue` first, the others in their order (К8).
//   ANSWER_POLL_MS <= 60000  runQueue reads the answers from Linear at least this often, whatever runs (К8).
// factory/linear-sync.mjs
//   allPages(fetchPage) -> Promise<node[]>  fetchPage(after) gives a Linear connection
//     { nodes, pageInfo: { hasNextPage, endCursor } }; the first call gets after = null, each next one the endCursor
//     of the page before (К7). syncFromLinear and takeAnswers read through it.

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY_SRC = read('factory/factory.mjs');

// A namespace import, so that a missing export fails each test that needs it, not the whole file.
const need = (mod, file, name) => { assert.equal(typeof mod[name], 'function', `${file} exports ${name} (INV-186)`); return mod[name]; };
const G = (name) => (...a) => need(gitCheck, 'factory/git-check.mjs', name)(...a);
const L = (name) => (...a) => need(lib, 'factory/lib.mjs', name)(...a);
const hasConflictMarkers = G('hasConflictMarkers');
const settleConflicts = G('settleConflicts');
const conflictSides = G('conflictSides');
const { unmergedFiles, mergeInProgress } = gitCheck;
const conflictMessage = L('conflictMessage');
const guardMessage = L('guardMessage');
const conflictStep = L('conflictStep');
const freshConflictMessage = L('freshConflictMessage');
const restartStep = L('restartStep');
const interruptedItem = L('interruptedItem');
const answerFirst = L('answerFirst');
const runnableBatch = L('runnableBatch');
const allPages = (...a) => need(linearSync, 'factory/linear-sync.mjs', 'allPages')(...a);

// The body of a top-level function of factory.mjs.
function fnBody(src, header) {
  const start = src.indexOf(header);
  assert.notEqual(start, -1, `factory.mjs has ${header}`);
  return src.slice(start, src.indexOf('\n}\n', start));
}

const VITE = 'apps/web/vite.config.ts'; // Защо 1, К1, К10: the INV-98 conflict
const PKG = 'apps/web/package.json';
const MENTION = '[@yoan](https://linear.app/invoicely-project/profiles/yoan)';
const PR = 'https://github.com/invoicely-organization/invoicely/pull/131';

// --- a real git repo: INV-98's branch and main after INV-100, both changed apps/web/vite.config.ts (Защо 1) ---

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const BASE_VITE = [
  "import { defineConfig } from 'vite';",
  "import react from '@vitejs/plugin-react';",
  '',
  'export default defineConfig({',
  '  plugins: [react()],',
  '});',
  '',
].join('\n');
// INV-98 on the branch: the web shows which commit is deployed.
const BRANCH_VITE = [
  "import { defineConfig } from 'vite';",
  "import react from '@vitejs/plugin-react';",
  '',
  'export default defineConfig({',
  '  plugins: [react()],',
  '  define: { __COMMIT__: JSON.stringify(process.env.RAILWAY_GIT_COMMIT_SHA ?? \'local\') },',
  '});',
  '',
].join('\n');
// INV-100 in main: the visual base with Tailwind.
const MAIN_VITE = [
  "import { defineConfig } from 'vite';",
  "import react from '@vitejs/plugin-react';",
  "import tailwindcss from '@tailwindcss/vite';",
  '',
  'export default defineConfig({',
  '  plugins: [react(), tailwindcss()],',
  '});',
  '',
].join('\n');
// What the implementer wrote: both sides, no markers.
const RESOLVED_VITE = [
  "import { defineConfig } from 'vite';",
  "import react from '@vitejs/plugin-react';",
  "import tailwindcss from '@tailwindcss/vite';",
  '',
  'export default defineConfig({',
  '  plugins: [react(), tailwindcss()],',
  '  define: { __COMMIT__: JSON.stringify(process.env.RAILWAY_GIT_COMMIT_SHA ?? \'local\') },',
  '});',
  '',
].join('\n');

function conflictRepo() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'inv-186-'));
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, VITE, BASE_VITE);
  write(dir, 'apps/web/src/main.tsx', "import './index.css';\n");
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'inv-98-api-i-web-kazvat-koj-commit-e-deplojnat');
  write(dir, VITE, BRANCH_VITE);
  git(dir, 'commit', '-q', '-am', 'INV-98: the deployed commit');
  git(dir, 'checkout', '-q', 'main');
  write(dir, VITE, MAIN_VITE);
  git(dir, 'commit', '-q', '-am', 'INV-100: the visual base');
  git(dir, 'checkout', '-q', 'inv-98-api-i-web-kazvat-koj-commit-e-deplojnat');
  try {
    git(dir, 'merge', '-q', '--no-edit', 'main');
  } catch {
    // the conflict in apps/web/vite.config.ts is the point
  }
  assert.equal(mergeInProgress(dir), true);
  assert.deepEqual(unmergedFiles(dir), [VITE]);
  return dir;
}

// --- К10 ---

test('К10: a file unmerged in the index but without conflict markers counts as resolved, and the merge commits', () => {
  const dir = conflictRepo();
  write(dir, VITE, RESOLVED_VITE); // the implementer fixed the file, no git add (Защо 1: the agent may not)
  assert.deepEqual(unmergedFiles(dir), [VITE], 'К10: "unmerged" in the index before the runner looks at it');
  const settled = settleConflicts(dir);
  assert.deepEqual(settled.resolved, [VITE]); // К10: "runner-ът го брои за решен"
  assert.deepEqual(settled.unresolved, []); // К10
  assert.deepEqual(unmergedFiles(dir), [], 'Какво правим 1: the runner marks it resolved (git add) itself');
  git(dir, 'commit', '-q', '--no-edit'); // К10: "прави commit на сливането"
  assert.equal(mergeInProgress(dir), false, 'К10: the merge is committed');
  assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'К10: a merge commit with two parents');
  assert.equal(git(dir, 'show', `HEAD:${VITE}`) + '\n', RESOLVED_VITE, 'К10: the implementer\'s resolution is what is committed');
});

test('К10: stepCode settles the conflicts before its check and before commitAll, then goes on to push', () => {
  const body = fnBody(FACTORY_SRC, 'async function stepCode(');
  const settle = body.indexOf('settleConflicts(');
  const commit = body.indexOf('commitAll(');
  assert.notEqual(settle, -1, 'К10: stepCode calls settleConflicts');
  assert.notEqual(commit, -1, 'stepCode commits with commitAll');
  assert.ok(settle < commit, 'К10: the files without markers are staged before the commit');
  const check = body.indexOf('unmergedFiles(');
  assert.ok(check === -1 || settle < check, 'Какво правим 1: "преди проверката"');
});

// --- К11 ---

test('К11: a line starting with <<<<<<< left in the file keeps the conflict unresolved', () => {
  const dir = conflictRepo();
  write(dir, VITE, `<<<<<<< HEAD\n${BRANCH_VITE}`); // К11: "ред, който започва с <<<<<<<"
  const settled = settleConflicts(dir);
  assert.deepEqual(settled.unresolved, [VITE]); // К11: "конфликтът е нерешен"
  assert.deepEqual(settled.resolved, []);
  assert.deepEqual(unmergedFiles(dir), [VITE], 'К11: a file with a marker is not staged');
});

test('К11: the markers are lines starting with <<<<<<<, ======= or >>>>>>>, nothing else', () => {
  assert.equal(hasConflictMarkers('<<<<<<< HEAD\nconst a = 1;\n'), true); // Какво правим 1
  assert.equal(hasConflictMarkers('const a = 1;\n=======\nconst a = 2;\n'), true); // Какво правим 1
  assert.equal(hasConflictMarkers('const a = 2;\n>>>>>>> main\n'), true); // Какво правим 1
  assert.equal(hasConflictMarkers(RESOLVED_VITE), false); // К10
  assert.equal(hasConflictMarkers("const arrow = 'a <<<<<<< b';\n// see >>>>>>> below\n"), false, 'Какво правим 1: only a line that starts with a marker');
});

// --- К1 ---

const FORBIDDEN = [/Put them back/i, /git checkout/i, /delete/i]; // К1

test('К1: the message for an unresolved conflict names the file, says keep both sides and remove the markers', () => {
  const message = conflictMessage([VITE]);
  assert.ok(message.includes(VITE), 'К1: "назовава файла"');
  assert.match(message, /both sides/i, 'К1: "да се запазят и двете страни"');
  assert.match(message, /marker/i, 'К1: "да се махнат маркерите"');
  assert.match(message, /other files/i, 'Какво правим 1: "не връщай и не трий други файлове"');
  for (const re of FORBIDDEN) assert.doesNotMatch(message, re, `К1: no ${re}`);
});

test('К1: with no other violation the same session gets only the conflict message, not guardFailed\'s', () => {
  const message = guardMessage({ violations: [], conflicts: [VITE] });
  assert.equal(message, conflictMessage([VITE])); // К1: "съобщение само за конфликта"
  for (const re of FORBIDDEN) assert.doesNotMatch(message, re, `К1: no ${re}`);
  assert.doesNotMatch(message, /outside your role/i, 'Защо 1: not the message for files outside the role');
});

test('К1: the first three times the conflict goes back to the same session with that message', () => {
  for (const tries of [0, 1, 2]) {
    const step = conflictStep({ files: [VITE], tries, pr: PR, mention: MENTION });
    assert.equal(step.action, 'retry', `К1: try ${tries + 1} of 3`); // Какво правим 1: "до 3 опита"
    assert.equal(step.message, conflictMessage([VITE])); // К1
    assert.equal(step.body, undefined, 'К1: nothing for Yoan');
  }
  assert.equal(lib.MAX_CONFLICT_TRIES, 3); // Какво правим 1
  assert.match(FACTORY_SRC, /\bconflictStep\s*\(/, 'К1: factory.mjs decides with conflictStep');
  assert.match(FACTORY_SRC, /\bguardMessage\s*\(/, 'К1: factory.mjs builds the session message with guardMessage');
});

// --- К2 ---

test('К2: conflictSides gives each file in conflict as on the branch (:2:) and as in main (:3:)', () => {
  const dir = conflictRepo();
  const sides = conflictSides(dir, [VITE]);
  assert.equal(sides.length, 1);
  assert.equal(sides[0].file, VITE);
  assert.equal(sides[0].branch.trimEnd(), BRANCH_VITE.trimEnd()); // Agent notes: git show :2:<file>
  assert.equal(sides[0].main.trimEnd(), MAIN_VITE.trimEnd()); // Agent notes: git show :3:<file>
});

test('К2: after three tries a new implementer session gets both versions of every file in conflict, not "Чака Йоан"', () => {
  const sides = [
    { file: VITE, branch: BRANCH_VITE, main: MAIN_VITE },
    { file: PKG, branch: '{ "name": "@invoicely/web", "version": "0.3.0" }\n', main: '{ "name": "@invoicely/web", "version": "0.2.1", "type": "module" }\n' },
  ];
  const step = conflictStep({ files: [VITE, PKG], tries: 3, sides, pr: PR, mention: MENTION });
  assert.equal(step.action, 'fresh'); // К2: "нова сесия на implementer-а"
  assert.equal(step.body, undefined, 'К2: "Задачата не отива в Чака Йоан"');
  assert.equal(step.message, freshConflictMessage(sides));
  for (const s of sides) {
    assert.ok(step.message.includes(s.file), `К2: ${s.file} is named`);
    assert.ok(step.message.includes(s.branch.trimEnd()), `К2: the branch version of ${s.file}`);
    assert.ok(step.message.includes(s.main.trimEnd()), `К2: the main version of ${s.file}`);
  }
  assert.match(FACTORY_SRC, /\bconflictSides\s*\(/, 'К2: factory.mjs reads both sides with conflictSides');
});

// --- К3 ---

test('К3: when the new session leaves the conflict too, the task goes to Yoan with "БЛОК: конфликт с main в <files>" and the PR', () => {
  const step = conflictStep({ files: [VITE], tries: 3, fresh: true, sides: [{ file: VITE, branch: BRANCH_VITE, main: MAIN_VITE }], pr: PR, mention: MENTION });
  assert.equal(step.action, 'ask'); // К3: "Чака Йоан"
  assert.ok(step.body.includes(`БЛОК: конфликт с main в ${VITE}`), `К3:\n${step.body}`);
  assert.ok(step.body.includes(PR), 'К3: "линк към PR-а"');
  const two = conflictStep({ files: [VITE, PKG], tries: 0, fresh: true, pr: PR, mention: MENTION });
  assert.equal(two.action, 'ask'); // К3: the new session's conflict is not sent back again
  assert.ok(two.body.includes('БЛОК: конфликт с main в '), two.body);
  assert.ok(two.body.includes(VITE) && two.body.includes(PKG), 'К3: every file is named');
});

// --- К4 ---

test('К4: a file outside the role gets guardFailed\'s message as today, and the conflict is a separate sentence by К1', () => {
  const violation = 'apps/web/src/version.test.ts matches deny "**/*.test.ts" for implementer'; // git-check.test.mjs form
  const message = guardMessage({ violations: [violation], conflicts: [VITE] });
  assert.ok(message.includes(violation), 'К4: the file outside the role');
  assert.match(message, /found files outside your role/, 'К4: "сегашното поведение на guardFailed" (Защо 1)');
  assert.match(message, /Put them back/, 'К4: as today, for the file outside the role');
  const conflict = conflictMessage([VITE]);
  const at = message.indexOf(conflict);
  assert.notEqual(at, -1, 'К4: "конфликтът е отделно изречение по К1"');
  assert.ok(!message.slice(0, at).includes(VITE), 'К4: the conflict file is not listed among the files outside the role');
  assert.ok(!message.slice(at + conflict.length).includes(VITE), 'К4: nor after the conflict sentence');
});

// --- К5 ---

const T0 = Date.parse('2026-12-01T23:10:00Z');
const min = (m) => T0 + m * 60000;

test('К5: while sessions run after a factory/ change, no new session starts for up to 5 minutes', () => {
  assert.deepEqual(restartStep({ wantedSince: null, now: min(0), running: 3 }), { action: 'run' }); // no change in main
  assert.equal(restartStep({ wantedSince: T0, now: min(0), running: 3 }).action, 'drain'); // К5: "не пуска нови"
  assert.equal(restartStep({ wantedSince: T0, now: min(4.9), running: 3 }).action, 'drain'); // К5
  assert.equal(lib.RESTART_WAIT_MS, 5 * 60 * 1000); // Какво правим 2: "най-много 5 минути"
});

test('К5: the runner restarts as soon as the sessions finish', () => {
  const step = restartStep({ wantedSince: T0, now: min(2), running: 0 });
  assert.equal(step.action, 'restart'); // К5: "щом те свършат"
  assert.equal(step.stop, 0);
});

test('К5: after 5 minutes it stops the rest and restarts, and logs "restart: N sessions stopped after 5 min"', () => {
  const step = restartStep({ wantedSince: T0, now: min(5), running: 3 });
  assert.equal(step.action, 'restart'); // К5: "щом минат 5 минути"
  assert.equal(step.stop, 3); // Какво правим 2: "спира останалите"
  assert.equal(step.line, 'restart: 3 sessions stopped after 5 min'); // К5
  assert.equal(restartStep({ wantedSince: T0, now: min(30), running: 2 }).line, 'restart: 2 sessions stopped after 5 min'); // К5: "с броя"
  assert.match(FACTORY_SRC, /\brestartStep\s*\(/, 'К5: factory.mjs decides the restart with restartStep');
});

// --- К6 ---

test('К6: a session stopped for the restart keeps its stage and session and continues with the interruption message', () => {
  const item = {
    issue: 'INV-104', repo: 'invoicely', title: 'Фактура: номер от 10 цифри', ui: false, branch: 'inv-104-faktura-nomer',
    brief: '/Users/yoandimitrov/.invoicely/briefs/INV-104.md', stage: 'code', since: '2026-12-01T22:40:00.000Z',
    sessions: { 'test-author': 'c3f2e4d6-7081-4c9d-8ebf-2a3b4c5d6e7f', implementer: 'd4a3f5e7-8192-4dae-9fc0-3b4c5d6e7f80' },
    testsCommit: '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b',
  };
  const before = structuredClone(item);
  const CONT = 'You were interrupted (the usage limit, a restart or the Mac turned off). Continue exactly where you stopped and finish the same instructions, ending with the RESULT line.'; // Agent notes: CONTINUE
  const next = interruptedItem(item, CONT);
  assert.equal(next.stage, 'code'); // К6: "задачата не губи стъпката си"
  assert.deepEqual(next.sessions, item.sessions); // К6: "същата сесия продължава"
  assert.equal(next.branch, item.branch);
  assert.equal(next.testsCommit, item.testsCommit);
  assert.equal(next.message, CONT); // К6: "със съобщението за прекъсване"
  assert.deepEqual(item, before, 'a pure function');
  assert.match(FACTORY_SRC, /\binterruptedItem\s*\(\s*[\w.]+\s*,\s*CONTINUE\b/, 'К6: factory.mjs marks the stopped sessions with CONTINUE');
});

// --- К7 ---

// A Linear stand-in: 120 tasks in Ready, pages of 50 (К7).
const READY = Array.from({ length: 120 }, (_, i) => ({
  identifier: `INV-${201 + i}`, title: `Задача за M2 и M3 № ${i + 1}`, gitBranchName: `yoansvdimitrov/inv-${201 + i}-zadacha`,
  description: '## Какво правим\n\nx\n\n## Критерии за приемане\n\n* **К1.** y', labels: { nodes: [] }, inverseRelations: { nodes: [] },
}));
function linearPages(nodes, size = 50) {
  const calls = [];
  const fetchPage = async (after) => {
    calls.push(after);
    const start = after == null ? 0 : Number(after.replace('cursor-', ''));
    const page = nodes.slice(start, start + size);
    const end = start + page.length;
    return { nodes: page, pageInfo: { hasNextPage: end < nodes.length, endCursor: `cursor-${end}` } };
  };
  return { fetchPage, calls };
}

test('К7: with 120 tasks in Ready, read in pages of 50, all 120 are seen', async () => {
  const { fetchPage, calls } = linearPages(READY);
  const all = await allPages(fetchPage);
  assert.equal(all.length, 120); // К7: "вижда и 120-те"
  assert.deepEqual(all.map((i) => i.identifier), READY.map((i) => i.identifier)); // К7: each once, in order
  assert.deepEqual(calls, [null, 'cursor-50', 'cursor-100']); // К7: "страници по 50"
  const { add } = linearSync.planFromReady(all, new Set());
  assert.equal(add.length, 120); // К7: all 120 are queued
});

test('К7: syncFromLinear and the reading of "Чака Йоан" go through every page', () => {
  const sync = fnBody(FACTORY_SRC, 'async function syncFromLinear(');
  assert.match(sync, /\ballPages\s*\(/, 'К7: syncFromLinear reads through allPages');
  assert.match(FACTORY_SRC, /hasNextPage/, 'К7: the queries ask for pageInfo');
  assert.match(FACTORY_SRC, /endCursor/, 'К7: the queries ask for the cursor');
  const answers = fnBody(FACTORY_SRC, 'async function takeAnswers(');
  assert.match(answers, /\ballPages\s*\(/, 'Какво правим 3: "четенето на Чака Йоан минават през всички страници"');
});

// --- К8 ---

const RUNNING = ['INV-301', 'INV-302', 'INV-303', 'INV-304', 'INV-305'];

test('К8: a task Yoan answered goes first in the queue and starts as soon as a place frees', () => {
  const queue = [
    ...RUNNING.map((issue) => ({ issue, stage: 'code' })),
    { issue: 'INV-306', stage: 'tests' },
    { issue: 'INV-307', stage: 'tests' },
    { issue: 'INV-288', stage: 'code', message: 'Yoan answered: Да, приеми предложението.' },
  ];
  const next = answerFirst(queue, 'INV-288');
  assert.equal(next[0].issue, 'INV-288'); // К8: "на първо място"
  assert.deepEqual(next.slice(1).map((t) => t.issue), ['INV-301', 'INV-302', 'INV-303', 'INV-304', 'INV-305', 'INV-306', 'INV-307']); // the others keep their order
  assert.equal(next.length, queue.length);
  const full = runnableBatch(next, { now: new Date('2026-12-01T23:20:00Z'), running: new Set(RUNNING), max: 5 });
  assert.deepEqual(full.map((t) => t.issue), []); // К8: 5 sessions run, it waits
  const freed = runnableBatch(next, { now: new Date('2026-12-01T23:21:00Z'), running: new Set(RUNNING.slice(1)), max: 5 });
  assert.deepEqual(freed.map((t) => t.issue), ['INV-288']); // К8: "тръгва, щом се освободи място"
});

test('К8: runQueue reads the answers from Linear on every round, at least every 60 seconds, whatever runs', () => {
  assert.equal(typeof lib.ANSWER_POLL_MS, 'number', 'factory/lib.mjs exports ANSWER_POLL_MS');
  assert.ok(lib.ANSWER_POLL_MS <= 60000, `К8: "до 60 секунди", got ${lib.ANSWER_POLL_MS}`);
  assert.match(FACTORY_SRC, /\bANSWER_POLL_MS\b/, 'К8: factory.mjs uses ANSWER_POLL_MS');
  assert.match(fnBody(FACTORY_SRC, 'async function runQueue('), /\btakeAnswers\s*\(/, 'Какво правим 4: "на всеки кръг на цикъла"');
  assert.match(FACTORY_SRC, /\banswerFirst\s*\(/, 'К8: the answered task goes first with answerFirst');
});

// --- К9 ---

test('К9: CI runs node --test factory/test/*.test.mjs, the old tests and these', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // К9
});
