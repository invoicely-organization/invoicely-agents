import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lib from '../lib.mjs';

// INV-97: the runner runs up to maxSessions sessions at once, one per task, and the implementer moves to Fable from
// fix round 4.
//
// Contract (the task names the code to change and asks for "a function that returns up to N tasks that are not
// running"; the rest is set by test-author, all pure except factory/store.mjs):
// factory/lib.mjs
//   DEFAULT_MAX_SESSIONS = 5
//   maxSessionsOf(config) -> number  config is ~/.invoicely/config.json parsed ({} when the file has no maxSessions);
//     config.maxSessions when set, else 5 (К9).
//   runnableBatch(queue, { now = new Date(), running = new Set(), max, limitUntil = 0 }) -> item[]
//     The queue items that may start now, in queue order: the same rule as nextRunnable (not stage 'review', waitUntil
//     passed), not an issue in `running` (issues with a step in progress), at most one item per issue, at most
//     max - running.size items, and none while now < limitUntil (the shared Claude limit, ms or Date) (К1, К2, К4, К6).
//   sessionsLine(count) -> string  the runner log line, '<count> sessions running' (К1).
//   limitWaitEntry({ until, running }) -> the ledger entry for a wait on the limit:
//     { status: 'limit_wait', until: <ISO string of the reset>, running: <sessions in progress> } (К4).
//   statusLines(sessions, now = new Date()) -> string[]  one line per running session for `factory status`;
//     sessions: [{ issue, role, startedAt }] (startedAt an ISO string); each line names the issue, the role and the
//     whole minutes it has run as "<n> min" (К5).
//   sessionModel({ role, round }) -> string | null  the --model for a session: 'claude-fable-5-2' for the implementer in
//     fix round 4 or 5 (round as roundStep counts it), null otherwise, so the model of the agent file applies (К7).
//   sessionArgs({ ..., model })  (existing) adds `--model <model>` when model is set, nothing when it is not (К7).
// factory/store.mjs (new; factory.mjs keeps its queue and ledger through it)
//   readQueue(file) -> item[]  ([] when the file does not exist)
//   writeQueue(file, queue)
//   updateItem(file, issue, change) -> may return a Promise; merges the object `change` into the item of `issue`.
//     Two calls at the same time both land in the file (К3).
//   appendLedger(file, entry)  one JSON line per entry; entries written at the same time are all kept (Какво правим 2).

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY_SRC = read('factory/factory.mjs');

// A namespace import, so that a missing export fails each test that needs it, not the whole file.
const need = (mod, file, name) => { assert.equal(typeof mod[name], 'function', `${file} exports ${name} (INV-97)`); return mod[name]; };
const L = (name) => (...a) => need(lib, 'factory/lib.mjs', name)(...a);
const maxSessionsOf = L('maxSessionsOf');
const runnableBatch = L('runnableBatch');
const sessionsLine = L('sessionsLine');
const limitWaitEntry = L('limitWaitEntry');
const statusLines = L('statusLines');
const sessionModel = L('sessionModel');
const sessionArgs = L('sessionArgs');

async function store() {
  try {
    return await import('../store.mjs');
  } catch (e) {
    assert.fail(`factory/store.mjs with readQueue, writeQueue, updateItem and appendLedger (INV-97 К3): ${e.message}`);
  }
}
const S = async (name) => need(await store(), 'factory/store.mjs', name);

// The body of a top-level function of factory.mjs.
function fnBody(src, header) {
  const start = src.indexOf(header);
  assert.notEqual(start, -1, `factory.mjs has ${header}`);
  return src.slice(start, src.indexOf('\n}\n', start));
}

const NOW = new Date('2026-12-01T22:30:00Z');
const issues = (items) => items.map((t) => t.issue);

// Four tasks of the M1 night that can all start: two UI, two backend.
const FOUR = [
  { issue: 'INV-101', stage: 'tests' },
  { issue: 'INV-102', stage: 'code' },
  { issue: 'INV-103', stage: 'tests' },
  { issue: 'INV-104', stage: 'code' },
];

// --- К1 ---

test('К1: with 4 runnable tasks and maxSessions 3, three different tasks start together', () => {
  const batch = runnableBatch(FOUR, { now: NOW, running: new Set(), max: 3 });
  assert.deepEqual(issues(batch), ['INV-101', 'INV-102', 'INV-103']); // К1: 3 sessions, each on a different task
});

test('К1: the fourth task starts as soon as one of the three finishes', () => {
  const full = runnableBatch(FOUR, { now: NOW, running: new Set(['INV-101', 'INV-102', 'INV-103']), max: 3 });
  assert.deepEqual(issues(full), []); // К1: no fourth session while 3 run
  const freed = runnableBatch(FOUR, { now: NOW, running: new Set(['INV-101', 'INV-103']), max: 3 });
  assert.deepEqual(issues(freed), ['INV-104']); // К1: INV-102 finished, INV-104 takes its place
});

test('К1: the runner log says "3 sessions running", and runQueue logs it', () => {
  assert.equal(sessionsLine(3), '3 sessions running'); // К1: "В лога има „3 sessions running“"
  assert.match(FACTORY_SRC, /\bsessionsLine\s*\(/, 'К1: factory.mjs writes the line with sessionsLine');
  assert.match(FACTORY_SRC, /\brunnableBatch\s*\(/, 'К1: factory.mjs picks the tasks with runnableBatch');
});

test('К1: a task waiting for its review or for its retry time does not take a session', () => {
  const queue = [
    { issue: 'INV-101', stage: 'review' },
    { issue: 'INV-102', stage: 'code', waitUntil: '2026-12-01T23:00:00Z' },
    { issue: 'INV-103', stage: 'tests' },
  ];
  assert.deepEqual(issues(runnableBatch(queue, { now: NOW, running: new Set(), max: 3 })), ['INV-103']); // nextRunnable's rule, INV-72
  assert.deepEqual(issues(runnableBatch(queue, { now: new Date('2026-12-01T23:01:00Z'), running: new Set(), max: 3 })), ['INV-102', 'INV-103']);
});

// --- К2 ---

test('К2: a task with a step in progress does not get a second session', () => {
  const batch = runnableBatch(FOUR, { now: NOW, running: new Set(['INV-102']), max: 5 });
  assert.deepEqual(issues(batch), ['INV-101', 'INV-103', 'INV-104']); // К2: INV-102 is running
});

test('К2: one task never gets two sessions from one batch, even with two queue entries', () => {
  const queue = [{ issue: 'INV-101', stage: 'tests' }, { issue: 'INV-101', stage: 'code' }, { issue: 'INV-102', stage: 'code' }];
  const batch = runnableBatch(queue, { now: NOW, running: new Set(), max: 5 });
  assert.deepEqual(issues(batch), ['INV-101', 'INV-102']); // К2: "втора сесия на същата задача не тръгва"
});

// --- К3 ---

function tmpDir() {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'inv-97-'));
}

test('К3: two updateItem at the same time both land in queue.json', async () => {
  const [writeQueue, readQueue, updateItem] = [await S('writeQueue'), await S('readQueue'), await S('updateItem')];
  const file = path.join(tmpDir(), 'queue.json');
  await writeQueue(file, [
    { issue: 'INV-101', stage: 'tests', branch: 'inv-101-fakturi-spisuk' },
    { issue: 'INV-102', stage: 'code', branch: 'inv-102-api-fakturi' },
  ]);
  await Promise.all([
    updateItem(file, 'INV-101', { stage: 'code', testsSha: '4f1c2a9' }),
    updateItem(file, 'INV-102', { stage: 'review', pr: 'https://github.com/invoicely-organization/invoicely/pull/121' }),
  ]);
  const queue = await readQueue(file);
  const byIssue = Object.fromEntries(queue.map((t) => [t.issue, t]));
  assert.equal(byIssue['INV-101'].stage, 'code'); // К3: the first change
  assert.equal(byIssue['INV-101'].testsSha, '4f1c2a9'); // К3
  assert.equal(byIssue['INV-102'].stage, 'review'); // К3: the second change
  assert.equal(byIssue['INV-102'].pr, 'https://github.com/invoicely-organization/invoicely/pull/121'); // К3
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.includes('4f1c2a9') && raw.includes('pull/121'), 'К3: both changes are in the file itself');
});

test('К3: two changes to the same item at the same time are both kept', async () => {
  const [writeQueue, readQueue, updateItem] = [await S('writeQueue'), await S('readQueue'), await S('updateItem')];
  const file = path.join(tmpDir(), 'queue.json');
  await writeQueue(file, [{ issue: 'INV-101', stage: 'code' }]);
  await Promise.all([updateItem(file, 'INV-101', { round: 2 }), updateItem(file, 'INV-101', { needsReviewRerun: true })]);
  const [item] = await readQueue(file);
  assert.equal(item.round, 2); // К3
  assert.equal(item.needsReviewRerun, true); // К3
});

test('К3: twenty steps updating their tasks at once lose nothing', async () => {
  const [writeQueue, readQueue, updateItem] = [await S('writeQueue'), await S('readQueue'), await S('updateItem')];
  const file = path.join(tmpDir(), 'queue.json');
  const ids = Array.from({ length: 20 }, (_, i) => `INV-${110 + i}`);
  await writeQueue(file, ids.map((issue) => ({ issue, stage: 'tests' })));
  await Promise.all(ids.map((issue, i) => updateItem(file, issue, { stage: 'code', costUsd: 1.25 + i })));
  const queue = await readQueue(file);
  assert.equal(queue.length, 20); // К3: no item lost
  for (const [i, issue] of ids.entries()) {
    const item = queue.find((t) => t.issue === issue);
    assert.equal(item.stage, 'code', `К3: ${issue}`);
    assert.equal(item.costUsd, 1.25 + i, `К3: ${issue}`);
  }
});

test('К3 (Какво правим 2): ledger entries written at the same time are all kept', async () => {
  const appendLedger = await S('appendLedger');
  const file = path.join(tmpDir(), 'runs.jsonl');
  const ids = Array.from({ length: 10 }, (_, i) => `INV-${110 + i}`);
  await Promise.all(ids.map((issue) => appendLedger(file, { issue, role: 'implementer', status: 'ok', costUsd: 2.4 })));
  const entries = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(entries.map((e) => e.issue).sort(), ids); // Какво правим 2: "дневникът не губи записи"
});

test('К3: factory.mjs keeps its queue and ledger through factory/store.mjs', () => {
  assert.match(FACTORY_SRC, /from\s*['"]\.\/store\.mjs['"]/, 'К3: factory.mjs imports ./store.mjs');
  assert.match(FACTORY_SRC, /\bupdateItem\s*\(/);
});

// --- К4 ---

test('К4: while the Claude limit holds no new session starts; after the reset they start again', () => {
  const reset = new Date('2026-12-02T02:00:00Z');
  const during = runnableBatch(FOUR, { now: NOW, running: new Set(['INV-101']), max: 5, limitUntil: reset.getTime() });
  assert.deepEqual(issues(during), []); // К4: "нови сесии не тръгват до часа на нулирането"
  const after = runnableBatch(FOUR, { now: new Date('2026-12-02T02:01:00Z'), running: new Set(['INV-101']), max: 5, limitUntil: reset.getTime() });
  assert.deepEqual(issues(after), ['INV-102', 'INV-103', 'INV-104']); // К4: after the reset
});

test('К4: the ledger entry of a limit wait has status limit_wait, the reset hour and the sessions running', () => {
  const entry = limitWaitEntry({ until: new Date('2026-12-02T02:00:00Z'), running: 3 });
  assert.equal(entry.status, 'limit_wait'); // К4
  assert.equal(entry.until, '2026-12-02T02:00:00.000Z'); // К4: "с часа"
  assert.equal(entry.running, 3); // К4: "и броя сесии в ход"
  assert.match(FACTORY_SRC, /\blimitWaitEntry\s*\(/, 'К4: factory.mjs writes every limit wait with limitWaitEntry');
  assert.match(FACTORY_SRC, /\bledger\s*\(\s*\{?\s*(\.\.\.)?\s*limitWaitEntry\s*\(/, 'К4: the entry goes to the ledger');
});

// --- К5 ---

test('К5: factory status shows every running session: the task, the role and its minutes', () => {
  const lines = statusLines([
    { issue: 'INV-101', role: 'test-author', startedAt: '2026-12-01T22:18:00Z' },
    { issue: 'INV-102', role: 'implementer', startedAt: '2026-12-01T21:43:30Z' },
  ], NOW);
  assert.equal(lines.length, 2); // К5: "всяка сесия в ход"
  assert.match(lines[0], /INV-101/); // К5: the task
  assert.match(lines[0], /test-author/); // К5: the role
  assert.match(lines[0], /\b12 min\b/); // К5: 22:18 to 22:30
  assert.match(lines[1], /INV-102/);
  assert.match(lines[1], /implementer/);
  assert.match(lines[1], /\b46 min\b/); // К5: 21:43:30 to 22:30 is 46 whole minutes
});

test('К5: factory status prints the running sessions with statusLines', () => {
  const start = FACTORY_SRC.indexOf("command === 'status'");
  assert.notEqual(start, -1, "factory.mjs has the 'status' command");
  assert.ok(/\bstatusLines\s*\(/.test(FACTORY_SRC.slice(start, start + 1500)), 'К5: the status command uses statusLines');
});

// --- К9 ---

test('К9: without maxSessions in config.json the runner runs up to 5 sessions', () => {
  assert.equal(lib.DEFAULT_MAX_SESSIONS, 5); // К9, Какво правим 1: "По подразбиране са 5"
  const config = { githubApp: { appId: 1046217, installationId: 58213904, slug: 'invoicely-agent-bot', botUserId: 219874532 }, budgetUsd: 15 };
  const max = maxSessionsOf(config);
  assert.equal(max, 5); // К9
  const seven = Array.from({ length: 7 }, (_, i) => ({ issue: `INV-${101 + i}`, stage: 'tests' }));
  assert.equal(runnableBatch(seven, { now: NOW, running: new Set(), max }).length, 5); // К9: "до 5 сесии наведнъж"
  assert.equal(maxSessionsOf({}), 5); // К9
  assert.equal(maxSessionsOf({ maxSessions: 3 }), 3); // К1: maxSessions from config.json
  assert.match(FACTORY_SRC, /\bmaxSessionsOf\s*\(/, 'К9: factory.mjs reads the limit with maxSessionsOf');
});

// --- К6 ---

test('К6: with maxSessions 1 the runner runs one session at a time, as now', () => {
  const max = maxSessionsOf({ maxSessions: 1 });
  assert.equal(max, 1); // К6
  assert.deepEqual(issues(runnableBatch(FOUR, { now: NOW, running: new Set(), max })), ['INV-101']); // К6: one session, the first task as nextRunnable
  assert.deepEqual(issues(runnableBatch(FOUR, { now: NOW, running: new Set(['INV-101']), max })), []); // К6: none while it runs
  assert.equal(runnableBatch(FOUR, { now: NOW, running: new Set(), max })[0].issue, lib.nextRunnable(FOUR, NOW).issue); // К6: "като сега"
});

// --- К7 ---

const agentModel = () => /^model:\s*(\S+)/m.exec(read('agents/implementer.md'))[1];

test('К7: the implementer in fix round 4 or 5 runs on claude-fable-5-2', () => {
  assert.equal(sessionModel({ role: 'implementer', round: 4 }), 'claude-fable-5-2'); // К7, Какво правим 4
  assert.equal(sessionModel({ role: 'implementer', round: 5 }), 'claude-fable-5-2'); // К7
});

test('К7: fix rounds 1 to 3 and the first implementation keep the model of agents/implementer.md', () => {
  for (const round of [undefined, 0, 1, 2, 3]) {
    const model = sessionModel({ role: 'implementer', round });
    assert.ok(model == null || model === agentModel(), `К7: round ${round} gets ${model}, not the agent file's model`); // К7: "модела от agents/implementer.md"
  }
});

test('К7: the session gets the model as --model, and no --model when there is none', () => {
  const base = { role: 'implementer', prompt: 'Fix round 4 of 5 for INV-102.', pluginDir: '/Users/yoandimitrov/.invoicely/plugin',
    sandboxFile: '/Users/yoandimitrov/projects/invoicely-agents/factory/sandbox.json' };
  const fable = sessionArgs({ ...base, model: 'claude-fable-5-2' });
  const i = fable.indexOf('--model');
  assert.notEqual(i, -1, 'Agent notes: "Моделът се подава на сесията като --model"');
  assert.equal(fable[i + 1], 'claude-fable-5-2'); // Agent notes: "Името е claude-fable-5-2"
  assert.equal(fable.filter((a) => a === '--model').length, 1);
  assert.ok(!sessionArgs({ ...base, model: null }).includes('--model'), 'К7: rounds 1-3 keep the agent file\'s model');
});

test('К7: runSession picks the model with sessionModel and the ledger entry keeps it', () => {
  assert.match(FACTORY_SRC, /\bsessionModel\s*\(/, 'К7: factory.mjs uses sessionModel');
  const entries = [...FACTORY_SRC.matchAll(/ledger\(\{([^}]*)\}\)/g)].map((m) => m[1]);
  assert.ok(entries.some((e) => /\bmodel\b/.test(e)), 'К7: "записът в дневника пази модела"');
});

// --- К8 ---

test('К8: CI runs node --test factory/test/*.test.mjs, the old tests and these', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // К8
});
