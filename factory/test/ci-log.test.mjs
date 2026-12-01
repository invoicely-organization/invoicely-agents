import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lib from '../lib.mjs';

// INV-101: on a red CI the implementer gets the failed lines of the log.
//
// Contract (the task names the file and two functions; test-author sets the rest):
// factory/ci-log.mjs (pure, except ciLog, which calls the gh it is given)
//   failedLines(logText) -> string  the failed lines of a `gh run view <run> --log-failed` log, each line without its
//     "job<TAB>step<TAB>time " prefix. TAP from node --test: every "not ok N - …" line with the 14 lines after it (К2).
//     Any other log (typecheck, lint, build): every line with "error", one line before and two after (К3).
//   redact(text) -> string  values that look like secrets (postgresql://user:password@, sb_secret_…, Bearer …) are
//     replaced with "[скрито]" (К7).
//   runOf(link) -> string | null  the run number from a check's link (".../runs/<номер>/job/...").
//   truncate(text, run) -> string  text of at most 4000 characters unchanged; longer text: its first 4000 characters
//     and the line "… още N реда; виж run <run>", N the lines left out (К4).
//   ciLog({ checks, gh }) -> Promise<string>  checks as `gh pr checks <pr> --json name,state,bucket,link` gives them.
//     For each failed check that is not the review (isReviewCheck), it calls
//     gh(['run', 'view', <run>, '--log-failed', ...]) (an async function returning stdout) and writes the check's
//     name, "run <номер>" and its failed lines, redacted and truncated (К1). When gh throws: the check's name and
//     "Логът на CI не можа да се прочете." and no throw (К5). No failed check but the review: '' and no gh call (К6).
// factory/lib.mjs
//   fixMessage({ ..., ciLog }) and roundStep({ ..., ciLog }) put ciLog in the implementer's message (К1, К5).
// factory/factory.mjs fixRound calls ciLog and writes "CI log attached" to the runner's log (Готово е, когато).

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

// A namespace import that does not throw, so that a missing module or export fails each test that needs it.
const ci = await import('../ci-log.mjs').catch((e) => ({ __missing: e.message }));
const need = (mod, file, name) => {
  assert.equal(typeof mod[name], 'function', `${file} exports ${name} (INV-101)${mod.__missing ? `: ${mod.__missing}` : ''}`);
  return mod[name];
};
const C = (name) => (...a) => need(ci, 'factory/ci-log.mjs', name)(...a);
const failedLines = C('failedLines');
const redact = C('redact');
const runOf = C('runOf');
const truncate = C('truncate');
const ciLog = C('ciLog');
const fixMessage = (...a) => need(lib, 'factory/lib.mjs', 'fixMessage')(...a);
const roundStep = (...a) => need(lib, 'factory/lib.mjs', 'roundStep')(...a);

// --- the data -------------------------------------------------------------------------------------------------------

const RUN = '46531398855'; // INV-101 Agent notes: the INV-76 run
const CHECK = 'types, lint and tests';
const LINK = `https://github.com/invoicely-organization/invoicely/actions/runs/${RUN}/job/133012345678`;
const PR = 'https://github.com/invoicely-organization/invoicely/pull/112';

// The log in the task's Agent notes, verbatim (INV-76, run 46531398855).
const INV76_LOG = [
  'types, lint and tests\tTests\t2026-11-30T22:54:05.0867444Z     # Subtest: К14: GET /health/ready is 200 while the database answers',
  'types, lint and tests\tTests\t2026-11-30T22:54:05.0882720Z     not ok 36 - К14: GET /health/ready is 200 while the database answers',
  'types, lint and tests\tTests\t2026-11-30T22:54:05.0883813Z       ---',
  'types, lint and tests\tTests\t2026-11-30T22:54:05.0884207Z       duration_ms: 19.510057',
  "types, lint and tests\tTests\t2026-11-30T22:54:05.0885550Z       location: '/home/runner/work/invoicely/invoicely/e2e/closed-database.test.mjs:712:3'",
  "types, lint and tests\tTests\t2026-11-30T22:54:05.0886325Z       failureType: 'testCodeFailure'",
  "types, lint and tests\tTests\t2026-11-30T22:54:05.0886773Z       error: 'fetch failed'",
  'types, lint and tests\tTests\t2026-11-30T22:54:05.0964065Z     # Subtest: К14: GET /health/ready is 503 when the database is stopped',
  'types, lint and tests\tTests\t2026-11-30T22:54:05.0992039Z     ok 37 - К14: GET /health/ready is 503 when the database is stopped',
].join('\n');

// A log line as `gh run view --log-failed` writes it.
let tick = 0;
const logLine = (job, step, text) => `${job}\t${step}\t2026-11-30T22:54:${String(5 + Math.floor(tick++ / 1000)).padStart(2, '0')}.${String(tick).padStart(7, '0')}Z ${text}`;
const asLog = (job, step, lines) => lines.map((l) => logLine(job, step, l)).join('\n');

// The failed lines as text, trimmed and without empty lines, so indentation and separators are the implementer's.
const linesOf = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);

// TAP of node --test with 36 passed tests and 1 failed (К2). The failed test's block is the 14 lines after "not ok".
const okTest = (n, name) => [`# Subtest: ${name}`, `ok ${n} - ${name}`, '  ---', `  duration_ms: ${(n * 1.37).toFixed(6)}`, "  type: 'test'", '  ...'];
const FAILED_BLOCK = [
  'not ok 36 - К14: GET /health/ready is 200 while the database answers',
  '  ---',
  '  duration_ms: 19.510057',
  "  type: 'test'",
  "  location: '/home/runner/work/invoicely/invoicely/e2e/closed-database.test.mjs:712:3'",
  "  failureType: 'testCodeFailure'",
  "  error: 'fetch failed'",
  "  code: 'ERR_TEST_FAILURE'",
  "  name: 'TypeError'",
  '  stack: |-',
  '    node:internal/deps/undici/undici:13510:13',
  '    async TestContext.<anonymous> (file:///home/runner/work/invoicely/invoicely/e2e/closed-database.test.mjs:713:20)',
  '    async Test.run (node:internal/test_runner/test:1062:7)',
  '    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)',
  '  ...',
];
const TAP_36_1 = asLog(CHECK, 'Tests', [
  ...Array.from({ length: 35 }, (_, i) => okTest(i + 1, `К${Math.floor(i / 3) + 1}: invoice 00000004${String(i + 10).padStart(2, '0')} keeps its totals`)).flat(),
  '# Subtest: К14: GET /health/ready is 200 while the database answers',
  ...FAILED_BLOCK,
  ...okTest(37, 'К14: GET /health/ready is 503 when the database is stopped'),
  '1..37',
  '# tests 37',
  '# suites 0',
  '# pass 36',
  '# fail 1',
  '# cancelled 0',
  '# duration_ms 4812.304115',
]);

// A typecheck that fails (К3): one error line; the lines 2 before and 3 after it must stay out.
const TYPECHECK_LOG = asLog(CHECK, 'Typecheck', [
  'Run pnpm -r typecheck',
  'Scope: 4 of 5 workspace projects',
  'packages/domain typecheck$ tsc --noEmit',
  "packages/domain typecheck: src/invoice/totals.ts(31,9): error TS2322: Type 'string' is not assignable to type 'number'.",
  'packages/domain typecheck:   31         vat: line.vatRate,',
  'packages/domain typecheck:                   ~~~',
  'packages/domain typecheck: Failed',
  'Exit status 2',
]);

// A lint that fails (К3), as eslint writes it.
const LINT_LOG = asLog(CHECK, 'Lint', [
  'Run pnpm lint',
  '> eslint .',
  '/home/runner/work/invoicely/invoicely/packages/web/src/InvoiceForm.tsx',
  "  17:9  error  'vatRate' is assigned a value but never used  @typescript-eslint/no-unused-vars",
  '  42:3  warning  Unexpected console statement  no-console',
  '  58:1  warning  Missing return type on function  @typescript-eslint/explicit-function-return-type',
  'ELIFECYCLE  Command failed with exit code 1.',
]);

// Secrets (К7), built from parts so that the repo's own secret scan does not take the test for a leak.
const DB_PASSWORD = ['Xk9pQ2', 'vLm7Rt'].join('');
const DB_URL = `postgresql://invoicely_app:${DB_PASSWORD}@10.0.3.12:5432/invoicely`;
const SB_SECRET = ['sb', 'secret', 'Zk3vQ9mW2xR7tY5uP1oL8nB4'].join('_');
const BEARER_TOKEN = ['eyJhbGciOiJIUzI1NiJ9', 'eyJyb2xlIjoic2VydmljZV9yb2xlIn0', 'Qm9ndXNTaWduYXR1cmU'].join('.');

// gh replaced: records its calls; answers --log-failed for the INV-76 run with the given log.
const fakeGh = (logs) => {
  const calls = [];
  const gh = async (args) => {
    args = args.map(String); // the run number may be given as a number
    calls.push(args);
    const run = Object.keys(logs).find((r) => args.includes(r));
    if (!args.includes('--log-failed') || run === undefined) throw new Error(`unexpected gh ${args.join(' ')}`);
    const log = logs[run];
    if (log instanceof Error) throw log;
    return log;
  };
  return { gh, calls };
};
const checks = (over = []) => [
  { name: CHECK, state: 'FAILURE', bucket: 'fail', link: LINK },
  { name: 'secret scan', state: 'SUCCESS', bucket: 'pass', link: 'https://github.com/invoicely-organization/invoicely/actions/runs/46531398856/job/133012345690' },
  { name: 'review / review', state: 'SKIPPED', bucket: 'skipping', link: 'https://github.com/invoicely-organization/invoicely/actions/runs/46531398857/job/133012345701' },
  ...over,
];

// --- К1 -------------------------------------------------------------------------------------------------------------

test('К1: the failed lines of the INV-76 log: not ok 36, its error and its location, without the log prefix', () => {
  const text = failedLines(INV76_LOG);
  assert.match(text, /not ok 36 - К14: GET \/health\/ready is 200 while the database answers/); // К1
  assert.match(text, /error: 'fetch failed'/); // К1
  assert.match(text, /location: '.*\/e2e\/closed-database\.test\.mjs:712:3'/); // К1
  assert.doesNotMatch(text, /2026-11-30T22:54:05/, 'the time prefix is removed (Agent notes)');
  assert.doesNotMatch(text, /types, lint and tests\tTests\t/, 'the job and step prefix is removed (Agent notes)');
});

test('К1: the run number comes from the check link', () => {
  assert.equal(String(runOf(LINK)), '46531398855'); // Agent notes: link contains /runs/<номер>/
});

test('К1: the CI log for a red check carries its name, the run number and the failed lines, from gh run view --log-failed', async () => {
  const { gh, calls } = fakeGh({ [RUN]: INV76_LOG });
  const text = await ciLog({ checks: checks(), gh });
  assert.equal(calls.length, 1);
  for (const arg of ['run', 'view', RUN, '--log-failed']) assert.ok(calls[0].includes(arg), `gh ${calls[0].join(' ')} has ${arg}`); // Какво правим
  assert.match(text, /types, lint and tests/); // К1: the check's name
  assert.match(text, /46531398855/); // К1: the run number
  assert.match(text, /not ok 36 - К14: GET \/health\/ready is 200 while the database answers/); // К1
  assert.match(text, /error: 'fetch failed'/); // К1
  assert.match(text, /location: '.*\/e2e\/closed-database\.test\.mjs:712:3'/); // К1
});

test('К1: the fix round message to the implementer carries the CI log (fixMessage and roundStep)', async () => {
  const { gh } = fakeGh({ [RUN]: INV76_LOG });
  const log = await ciLog({ checks: checks(), gh });
  const message = fixMessage({ round: 1, maxRounds: 5, review: null, failed: [CHECK], ciLog: log });
  assert.match(message, /Fix round 1 of 5/);
  assert.match(message, /types, lint and tests/); // К1
  assert.match(message, /46531398855/); // К1
  assert.match(message, /not ok 36 - К14: GET \/health\/ready is 200 while the database answers/); // К1
  assert.match(message, /error: 'fetch failed'/); // К1
  assert.match(message, /location: '.*\/e2e\/closed-database\.test\.mjs:712:3'/); // К1
  const step = roundStep({ round: 1, pr: PR, failed: [CHECK], ciLog: log });
  assert.equal(step.action, 'fix');
  assert.match(step.message, /not ok 36 - К14: GET \/health\/ready is 200 while the database answers/); // К1
  assert.match(step.message, /error: 'fetch failed'/); // К1
});

test('К1: fixRound in factory.mjs takes the CI log from ci-log.mjs and logs "CI log attached"', () => {
  const src = fs.readFileSync(path.join(ROOT, 'factory/factory.mjs'), 'utf8');
  assert.match(src, /from '\.\/ci-log\.mjs'/); // Agent notes: called where the fix round is made
  assert.match(src, /CI log attached/); // Готово е, когато: "CI log attached" in the runner's log
});

// --- К2 -------------------------------------------------------------------------------------------------------------

test('К2: TAP with 36 passed and 1 failed gives only the failed test and the 14 lines after it', () => {
  const lines = linesOf(failedLines(TAP_36_1));
  assert.deepEqual(lines, FAILED_BLOCK.map((l) => l.trim())); // К2: "not ok 36" and its 14 lines
  assert.equal(lines.length, 15); // К2: 1 + 14
  assert.ok(!lines.some((l) => /^ok \d+ /.test(l)), 'no "ok …" line'); // К2
  assert.doesNotMatch(lines.join('\n'), /# pass 36/);
});

// --- К3 -------------------------------------------------------------------------------------------------------------

test('К3: a failed typecheck gives its error line with one line before and two after', () => {
  assert.deepEqual(linesOf(failedLines(TYPECHECK_LOG)), [
    'packages/domain typecheck$ tsc --noEmit', // К3: one before
    "packages/domain typecheck: src/invoice/totals.ts(31,9): error TS2322: Type 'string' is not assignable to type 'number'.", // К3
    'packages/domain typecheck:   31         vat: line.vatRate,', // К3: two after
    'packages/domain typecheck:                   ~~~',
  ]);
});

test('К3: a failed lint gives its error line with one line before and two after', () => {
  assert.deepEqual(linesOf(failedLines(LINT_LOG)), [
    '/home/runner/work/invoicely/invoicely/packages/web/src/InvoiceForm.tsx', // К3: one before
    "17:9  error  'vatRate' is assigned a value but never used  @typescript-eslint/no-unused-vars", // К3
    '42:3  warning  Unexpected console statement  no-console', // К3: two after
    '58:1  warning  Missing return type on function  @typescript-eslint/explicit-function-return-type',
  ]);
});

// --- К4 -------------------------------------------------------------------------------------------------------------

// 200 lines of 39 characters: with their line breaks, the first 100 are exactly 4000 characters.
const LONG = Array.from({ length: 200 }, (_, i) => `src/cells.ts(${i + 1},1): error TS2322 `.padEnd(39, 'x'));

test('К4: over 4000 characters: the first 4000 and "… още N реда; виж run <номер>"', () => {
  const text = truncate(LONG.join('\n'), RUN);
  const [head] = text.split('… още');
  assert.ok(head.length <= 4001, `at most 4000 characters before the note, got ${head.length}`); // К4
  assert.ok(text.startsWith(LONG.slice(0, 100).join('\n')), 'the first 4000 characters are kept'); // К4
  assert.ok(!text.includes(LONG[100]), 'line 101 is left out');
  assert.match(text, /… още 100 реда; виж run 46531398855/); // К4: 200 lines, 100 kept
});

test('К4: 4000 characters or fewer stay as they are', () => {
  const short = LONG.slice(0, 100).join('\n'); // 3999 characters
  assert.equal(truncate(short, RUN), short); // К4
  assert.equal(truncate(INV76_LOG, RUN), INV76_LOG);
});

test('К4: the CI log of a run with many failed tests is cut with the note and the run number', async () => {
  const many = asLog(CHECK, 'Tests', Array.from({ length: 40 }, (_, i) => [
    `# Subtest: К${i + 1}: invoice 00000005${String(i + 10).padStart(2, '0')} is rejected without EIK 204567893`,
    ...FAILED_BLOCK.map((l, j) => (j === 0 ? `not ok ${i + 1} - К${i + 1}: invoice 00000005${String(i + 10).padStart(2, '0')} is rejected without EIK 204567893` : l)),
  ]).flat());
  const { gh } = fakeGh({ [RUN]: many });
  const text = await ciLog({ checks: checks(), gh });
  assert.match(text, /not ok 1 - К1: invoice 0000000510 is rejected/); // К4: the first 4000 characters
  assert.doesNotMatch(text, /not ok 40 - /, 'the last failed test is past 4000 characters');
  assert.match(text, /… още \d+ реда; виж run 46531398855/); // К4
});

// --- К5 -------------------------------------------------------------------------------------------------------------

test('К5: when gh cannot read the log, the check name and "Логът на CI не можа да се прочете." and no throw', async () => {
  const { gh } = fakeGh({ [RUN]: new Error('HTTP 410: run logs have expired (https://api.github.com/repos/invoicely-organization/invoicely/actions/runs/46531398855/logs)') });
  const text = await ciLog({ checks: checks(), gh });
  assert.match(text, /types, lint and tests/); // К5: the check's name
  assert.match(text, /Логът на CI не можа да се прочете\./); // К5
  const message = fixMessage({ round: 2, maxRounds: 5, review: null, failed: [CHECK], ciLog: text });
  assert.match(message, /Fix round 2 of 5/); // К5: the round goes as now
  assert.match(message, /types, lint and tests/);
  assert.match(message, /Логът на CI не можа да се прочете\./); // К5
});

test('К5: a network error from gh does not stop the runner either', async () => {
  const gh = async () => { throw new Error('error connecting to api.github.com'); };
  const text = await ciLog({ checks: checks(), gh });
  assert.match(text, /Логът на CI не можа да се прочете\./); // К5
});

// --- К6 -------------------------------------------------------------------------------------------------------------

test('К6: only the review check red: no CI log is taken', async () => {
  const { gh, calls } = fakeGh({ '46531398857': INV76_LOG });
  const onlyReview = [
    { name: CHECK, state: 'SUCCESS', bucket: 'pass', link: LINK },
    { name: 'secret scan', state: 'SUCCESS', bucket: 'pass', link: 'https://github.com/invoicely-organization/invoicely/actions/runs/46531398856/job/133012345690' },
    { name: 'review / review', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/invoicely-organization/invoicely/actions/runs/46531398857/job/133012345701' },
  ];
  const text = await ciLog({ checks: onlyReview, gh });
  assert.equal(calls.length, 0); // К6: gh is not called
  assert.equal(text, ''); // К6
  const plainReview = [{ name: 'review', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/invoicely-organization/invoicely-agents/actions/runs/46531398858/job/133012345712' }];
  assert.equal(await ciLog({ checks: plainReview, gh }), ''); // К6: the check named "review" in invoicely-agents
  assert.equal(calls.length, 0); // К6
});

test('К6: a red review next to a red CI check: the log only of the CI check', async () => {
  const { gh, calls } = fakeGh({ [RUN]: INV76_LOG });
  const both = checks().map((c) => (c.name === 'review / review' ? { ...c, state: 'FAILURE', bucket: 'fail' } : c));
  const text = await ciLog({ checks: both, gh });
  assert.equal(calls.length, 1); // К6: only the CI check's run
  assert.ok(calls[0].includes(RUN));
  assert.doesNotMatch(text, /46531398857/);
});

// --- К7 -------------------------------------------------------------------------------------------------------------

test('К7: a postgresql:// URL with a password is hidden', () => {
  const text = redact(`error: 'connect ECONNREFUSED ${DB_URL}'`);
  assert.ok(!text.includes(DB_PASSWORD), text); // К7
  assert.match(text, /\[скрито\]/); // К7
});

test('К7: an sb_secret_ key is hidden', () => {
  const text = redact(`SUPABASE_SECRET_KEY=${SB_SECRET}`);
  assert.ok(!text.includes(SB_SECRET), text); // К7
  assert.ok(!text.includes('Zk3vQ9mW2xR7tY5uP1oL8nB4'), text); // К7
  assert.match(text, /\[скрито\]/); // К7
});

test('К7: a Bearer token is hidden', () => {
  const text = redact(`> Authorization: Bearer ${BEARER_TOKEN}`);
  assert.ok(!text.includes(BEARER_TOKEN), text); // К7
  assert.ok(!text.includes('Qm9ndXNTaWduYXR1cmU'), text); // К7
  assert.match(text, /\[скрито\]/); // К7
});

test('К7: lines without secrets stay as they are', () => {
  const plain = "error: 'fetch failed'\nlocation: '/home/runner/work/invoicely/invoicely/e2e/closed-database.test.mjs:712:3'";
  assert.equal(redact(plain), plain);
});

test('К7: a secret in the failed lines never reaches the CI log', async () => {
  const log = asLog(CHECK, 'Tests', [
    '# Subtest: К3: the app role cannot read audit_log',
    'not ok 12 - К3: the app role cannot read audit_log',
    '  ---',
    '  duration_ms: 41.200113',
    `  error: 'connect ECONNREFUSED ${DB_URL}'`,
    `  headers: { authorization: 'Bearer ${BEARER_TOKEN}', apikey: '${SB_SECRET}' }`,
    '  ...',
  ]);
  const { gh } = fakeGh({ [RUN]: log });
  const text = await ciLog({ checks: checks(), gh });
  assert.match(text, /not ok 12 - К3: the app role cannot read audit_log/);
  for (const secret of [DB_PASSWORD, SB_SECRET, BEARER_TOKEN]) assert.ok(!text.includes(secret), `${secret.slice(0, 6)}… is hidden`); // К7
  assert.match(text, /\[скрито\]/); // К7
});

// --- К8 -------------------------------------------------------------------------------------------------------------

test('К8: the existing factory tests still pass', () => {
  const dir = path.join(ROOT, 'factory/test');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs') && f !== 'ci-log.test.mjs').map((f) => path.join(dir, f));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // run as its own test run, not as a child of this one
  const run = spawnSync(process.execPath, ['--test', ...files], { cwd: ROOT, env, encoding: 'utf8', timeout: 120000 });
  assert.equal(run.status, 0, `node --test factory/test/*.test.mjs failed:\n${(run.stdout ?? '').split('\n').filter((l) => /^not ok|# fail/.test(l.trim())).join('\n')}`); // К8
});
