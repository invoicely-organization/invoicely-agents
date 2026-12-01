import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lib from '../lib.mjs';

// INV-195: the session's output is not cut at 8192 bytes. stdout goes straight to a file (not a pipe), stderr to the
// session log, and a result that still does not read as JSON resumes the same session once before it counts as an error.
//
// Contract (the task names factory.mjs's runClaude, which runs on import and is not exported, so test-author sets it):
// factory/session-process.mjs (new; runClaude in factory.mjs starts every session through it)
//   runProcess({ command = 'claude', args, cwd, env, resultFile, logFile, onStart = () => {} })
//     -> Promise<{ code, stdout, bytes, spawnError? }>
//     Opens resultFile and logFile and hands their descriptors to the child as stdout and stderr
//     (stdio: ['ignore', <fd>, <fd>], no 'pipe'), closes them in the parent after spawn, and on 'close' reads resultFile:
//     stdout is its whole text, bytes its size. onStart(child) is called once when the process has started (the 'spawn'
//     event), as runClaude's onStart today. A command that cannot be started resolves (never rejects) with
//     { code: null, spawnError } and does not call onStart, as runClaude does today (К6).
// factory/lib.mjs
//   sessionFiles({ logsDir, issue, role, started }) -> { resultFile, logFile }  both in logsDir; each name carries the
//     issue, the role and the start time as the log has it today (`<issue>-<role>-<ISO with ':' and '.' as '-'>`);
//     logFile ends in '.log'; resultFile is another file (К3).
//   unreadableResult({ code, stdout, bytes, tries }) -> null | { action, entry, message }
//     null when code is not 0 or stdout holds a readable JSON result (settled as today);
//     code 0, unreadable, tries 0  -> { action: 'resume', entry: { status: 'unreadable_result', bytes }, message }
//                                     the same session is resumed once with message (the interruption) (К4);
//     code 0, unreadable, tries >= 1 -> { action: 'error' }  today's error behaviour (К5).
//     tries: the times this session was already resumed for an unreadable result.

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY_SRC = read('factory/factory.mjs');

// A namespace import, so that a missing export fails each test that needs it, not the whole file.
const need = (mod, file, name) => { assert.equal(typeof mod[name], 'function', `${file} exports ${name} (INV-195)`); return mod[name]; };
const L = (name) => (...a) => need(lib, 'factory/lib.mjs', name)(...a);
const sessionFiles = L('sessionFiles');
const unreadableResult = L('unreadableResult');

async function sessionProcess() {
  try {
    return await import('../session-process.mjs');
  } catch (e) {
    assert.fail(`factory/session-process.mjs with runProcess (INV-195): ${e.message}`);
  }
}
const runProcess = async (...a) => need(await sessionProcess(), 'factory/session-process.mjs', 'runProcess')(...a);

function tmpDir() {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'inv-195-'));
}

// A stand-in for `claude`: a small node script that writes the file given as its first argument to stdout, an optional
// text to stderr, and exits at once (К1: "запише ... на stdout и излезе веднага").
function fakeClaude(dir) {
  const file = path.join(dir, 'fake-claude.mjs');
  fs.writeFileSync(file, [
    "import fs from 'node:fs';",
    'const [out, err] = process.argv.slice(2);',
    'if (err) process.stderr.write(err);',
    'process.stdout.write(fs.readFileSync(out));',
    'process.exit(0);',
    '',
  ].join('\n'));
  return file;
}

// The JSON line `claude -p --output-format json` ends with, padded in its report to exactly `size` bytes.
const SESSION_ID = '7c1f3e52-9a4b-4d1e-8f20-5b6a3c9d0e17';
function resultJson(report, size = null) {
  const make = (r) => JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, duration_ms: 241873, num_turns: 37,
    result: r, session_id: SESSION_ID, total_cost_usd: 2.4137,
  }) + '\n';
  if (size == null) return make(report);
  const pad = size - Buffer.byteLength(make(report + '\n'));
  return make(report + '\n' + 'x'.repeat(pad));
}
const REPORT = 'Wrote factory/test/vat-cells.test.mjs: К1-К4 fail on the missing export.\nRESULT: DONE';

// --- К1 ---

test('К1: 200 000 bytes of JSON written while the runner loop is blocked for 3 s are read whole', async () => {
  const dir = tmpDir();
  const big = resultJson(REPORT, 200000);
  assert.equal(Buffer.byteLength(big), 200000); // К1: "200 000 байта валиден JSON" (the input itself)
  fs.writeFileSync(path.join(dir, 'big.json'), big);
  const files = { resultFile: path.join(dir, 'INV-192-test-author.json'), logFile: path.join(dir, 'INV-192-test-author.log') };
  const pending = runProcess({ command: process.execPath, args: [fakeClaude(dir), path.join(dir, 'big.json')], cwd: dir, env: process.env, ...files });
  execFileSync('sleep', ['3']); // К1, Agent notes: the runner loop is blocked for 3 seconds right after spawn
  const r = await pending;
  assert.equal(r.code, 0); // К1: the stand-in exits with 0
  assert.equal(r.bytes, 200000); // К1: "прочита целия JSON"
  assert.equal(r.stdout, big); // К1: byte for byte what the session wrote
  assert.equal(fs.statSync(files.resultFile).size, 200000); // К1, Какво правим 1: the result is in the file
});

test('К1: the result of a long output is the same as of a short one', async () => {
  const dir = tmpDir();
  const results = [];
  for (const [name, text] of [['short', resultJson(REPORT)], ['long', resultJson(REPORT, 200000)]]) {
    fs.writeFileSync(path.join(dir, `${name}.json`), text);
    const pending = runProcess({ command: process.execPath, args: [fakeClaude(dir), path.join(dir, `${name}.json`)], cwd: dir, env: process.env,
      resultFile: path.join(dir, `${name}.result.json`), logFile: path.join(dir, `${name}.log`) });
    execFileSync('sleep', ['3']); // К1
    const r = await pending;
    const parsed = lib.parseResult(r.stdout);
    results.push({ isError: parsed.isError, sessionId: parsed.sessionId, costUsd: parsed.costUsd, outcome: lib.classify(parsed) });
    assert.equal(unreadableResult({ code: r.code, stdout: r.stdout, bytes: r.bytes, tries: 0 }), null); // К1: readable, settled as today
  }
  assert.deepEqual(results[1], results[0]); // К1: "резултатът на сесията е същият като при кратък изход"
  assert.deepEqual(results[0], { isError: false, sessionId: SESSION_ID, costUsd: 2.4137, outcome: 'done' }); // К1: from the JSON above
});

test('К1: the child gets files as stdout and stderr, not a pipe', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'factory/session-process.mjs'), 'utf8');
  assert.match(src, /\bopenSync\s*\(/, 'Agent notes: "const fd = fs.openSync(resultFile, \'w\')"');
  assert.doesNotMatch(src, /['"]pipe['"]/, 'Какво правим 1: "не през pipe"');
  assert.match(FACTORY_SRC, /\brunProcess\s*\(/, 'К1: runClaude starts the session with runProcess');
  assert.doesNotMatch(FACTORY_SRC, /spawn\(\s*['"]claude['"][^)]*['"]pipe['"]/, 'К1: no claude session through a pipe in factory.mjs');
});

// --- К2 ---

test('К2: what the session writes to stderr is in the session log and not in the result', async () => {
  const dir = tmpDir();
  const json = resultJson(REPORT);
  fs.writeFileSync(path.join(dir, 'out.json'), json);
  const warning = 'Warning: sandbox denied write to ../invoicely/apps/web/vite.config.ts\n';
  const files = { resultFile: path.join(dir, 'INV-188-implementer.json'), logFile: path.join(dir, 'INV-188-implementer.log') };
  const r = await runProcess({ command: process.execPath, args: [fakeClaude(dir), path.join(dir, 'out.json'), warning], cwd: dir, env: process.env, ...files });
  assert.equal(r.code, 0);
  assert.ok(fs.readFileSync(files.logFile, 'utf8').includes(warning), 'К2: "текстът е в лога на сесията"');
  assert.equal(r.stdout, json); // К2: "не се смесва с JSON-а на резултата"
  assert.equal(fs.readFileSync(files.resultFile, 'utf8'), json); // К2
  assert.equal(lib.parseResult(r.stdout).sessionId, SESSION_ID); // К2: the result still reads
});

// --- К3 ---

test('К3: the result file and the log file are in the logs folder, named by task, role and time', () => {
  const logsDir = '/Users/yoandimitrov/.invoicely/logs';
  const started = new Date('2026-12-01T04:39:27.776Z'); // Защо: INV-192-test-author-2026-12-01T04-39-27-776Z.log
  const { resultFile, logFile } = sessionFiles({ logsDir, issue: 'INV-192', role: 'test-author', started });
  assert.equal(logFile, '/Users/yoandimitrov/.invoicely/logs/INV-192-test-author-2026-12-01T04-39-27-776Z.log'); // К3: "както сегашния лог"
  assert.equal(path.dirname(resultFile), logsDir); // К3: "в ~/.invoicely/logs/"
  const name = path.basename(resultFile);
  assert.ok(name.includes('INV-192') && name.includes('test-author') && name.includes('2026-12-01T04-39-27-776Z'), `К3: ${name} names the task, the role and the time`);
  assert.notEqual(resultFile, logFile); // К3: "файл с резултата и файл с лога"
});

test('К3: after the session both files exist, and runSession takes their names from sessionFiles', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'out.json'), resultJson(REPORT));
  const files = sessionFiles({ logsDir: dir, issue: 'INV-77', role: 'implementer', started: new Date('2026-12-01T01:42:05.112Z') });
  await runProcess({ command: process.execPath, args: [fakeClaude(dir), path.join(dir, 'out.json'), 'started\n'], cwd: dir, env: process.env, ...files });
  assert.ok(fs.existsSync(files.resultFile), 'К3: the result file is there');
  assert.ok(fs.existsSync(files.logFile), 'К3: the log file is there');
  assert.match(FACTORY_SRC, /\bsessionFiles\s*\(/, 'К3: factory.mjs names the files with sessionFiles');
});

// --- К4 ---

// What INV-192's test-author left on 01.12.2026: exactly 8192 bytes, cut in the middle of the JSON (Защо).
const LONG_REPORT = 'Permission denials:\n' + Array.from({ length: 200 }, (_, i) => `- Write factory/fixtures/case-${i}.json denied by role-guard`).join('\n') + '\nRESULT: DONE';
const CUT = Buffer.from(resultJson(LONG_REPORT)).subarray(0, 8192).toString('utf8');

test('К4: a result of exit code 0 that is not JSON resumes the same session once, with unreadable_result and the size', () => {
  assert.equal(CUT.length, 8192); // Защо: "записаният му изход е точно 8192 байта"
  assert.throws(() => JSON.parse(CUT)); // Защо: "JSON.parse пада"
  const step = unreadableResult({ code: 0, stdout: CUT, bytes: 8192, tries: 0 });
  assert.ok(step, 'К4: an unreadable result is not settled as it is');
  assert.equal(step.action, 'resume'); // К4: "същата сесия се подновява веднъж", not "Чака Йоан"
  assert.equal(step.entry.status, 'unreadable_result'); // К4, Какво правим 3
  assert.equal(step.entry.bytes, 8192); // К4: "с размера в байтове"
  assert.equal(typeof step.message, 'string'); // Какво правим 3: "със съобщението за прекъсване"
  assert.ok(step.message.length > 0);
});

test('К4: an empty result file with code 0 also resumes the session', () => {
  const step = unreadableResult({ code: 0, stdout: '', bytes: 0, tries: 0 });
  assert.equal(step.action, 'resume'); // К4
  assert.deepEqual(step.entry, { status: 'unreadable_result', bytes: 0 }); // К4
});

test('К4: a readable result or a non-zero exit is settled as today', () => {
  assert.equal(unreadableResult({ code: 0, stdout: resultJson(REPORT), bytes: Buffer.byteLength(resultJson(REPORT)), tries: 0 }), null); // К1/К4: readable
  assert.equal(unreadableResult({ code: 1, stdout: CUT, bytes: 8192, tries: 0 }), null); // К4: only "излязъл с код 0"
});

test('К4: the runner resumes with unreadableResult and writes its entry to the ledger', () => {
  assert.match(FACTORY_SRC, /\bunreadableResult\s*\(/, 'К4: factory.mjs checks every result with unreadableResult');
  assert.match(FACTORY_SRC, /\bledger\s*\(\s*\{?[^)]*\.entry\b|\bledger\s*\(\s*\w*\.entry\b/, 'К4: ledger(...entry)');
});

// --- К5 ---

test('К5: when the resumed session is unreadable too, today\'s error behaviour applies', () => {
  const step = unreadableResult({ code: 0, stdout: CUT, bytes: 8192, tries: 1 });
  assert.equal(step.action, 'error'); // К5: "важи сегашното поведение за грешка"
  assert.equal(lib.classify(lib.parseResult(CUT)), 'error'); // К5, Agent notes: the error status comes from lib.mjs as now
});

// --- К6 ---

test('К6: a claude that cannot be started resolves with spawnError and code null, and the runner goes on', async () => {
  const dir = tmpDir();
  let started = 0;
  const r = await runProcess({ command: path.join(dir, 'no-such-claude'), args: ['-p', 'x'], cwd: dir, env: process.env,
    resultFile: path.join(dir, 'INV-195-test-author.json'), logFile: path.join(dir, 'INV-195-test-author.log'), onStart: () => { started += 1; } });
  assert.equal(r.code, null); // К6: "както сега" (runClaude: finish({ code: null, stdout, spawnError }))
  assert.ok(r.spawnError, 'К6: "стъпката не е тръгнала"');
  assert.equal(r.spawnError.code, 'ENOENT'); // К6: "няма го"
  assert.equal(started, 0); // К6: the session never started
});

test('К6: onStart is still called once when the process does start', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'out.json'), resultJson(REPORT));
  let started = 0;
  await runProcess({ command: process.execPath, args: [fakeClaude(dir), path.join(dir, 'out.json')], cwd: dir, env: process.env,
    resultFile: path.join(dir, 'r.json'), logFile: path.join(dir, 'r.log'), onStart: () => { started += 1; } });
  assert.equal(started, 1); // Agent notes: "началото ѝ през onStart на събитието spawn ... го запази"
});

// --- К7 ---

test('К7: CI runs node --test factory/test/*.test.mjs, the old tests and these', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // К7
});
