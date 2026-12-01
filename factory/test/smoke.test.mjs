import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// INV-99: after every merge into invoicely the runner waits for staging to run the merged commit, runs the @smoke E2E
// scenarios (`pnpm e2e:staging`) against it, and on red creates a fix task in Ready.
//
// Contract (the task names `finish` in factory/factory.mjs as the place and gives no module; test-author sets it).
// factory/smoke.mjs
//   createSmokeTrigger(deps) -> { merged(m), idle() }
//     merged({ repo, issue, sha, projectId })  called by `finish` after a merge, without await: it returns at once and
//       the smoke check goes on in the background, outside the sessions and maxSessions (К8). repo is taskRepo's value;
//       only 'invoicely' starts a check (К1). issue is the merged task ('INV-120'), sha the merge commit, projectId
//       the merged task's Linear project.
//       Only the newest merge is checked: a merge that comes while an older one waits for its deploy or is queued
//       replaces it; a check already running e2e finishes and then the newest pending merge is checked (К7).
//     idle() -> Promise  resolves when no check is running or pending.
//   deps (all replaced in these tests; staging and `pnpm e2e:staging` are never reached):
//     fetchText(url) -> Promise<string>   GET of the url; may throw (Render asleep, 502): the commit is not shown yet.
//     sleep(ms) -> Promise; now() -> ms   the runner's clock.
//     prepareCopy(sha) -> Promise<dir>    the separate copy of main (e.g. `smoke`) checked out at sha, ready to run
//                                          (pnpm install and playwright chromium on the first run).
//     run(cmd, args, { cwd, env }) -> Promise<{ code, output }>  a process; output is stdout and stderr.
//     accountFile                          path of ~/.invoicely/staging-test.env (KEY=value lines).
//     ledger(entry); log(text)            the runner's ledger (runs.jsonl) and its log.
//     smokeIssues() -> Promise<[{ identifier, title, state: { type } }]>  Linear issues whose title starts with
//                                          "Staging smoke е червен"; state.type as Linear gives it (completed and
//                                          canceled are closed, the rest open).
//     createIssue(input) -> Promise<{ identifier }>  input: { title, description, state: 'Ready', priority: 1,
//                                          projectId, relatedTo: <merged issue identifier> }.
//     comment(identifier, body)            a comment on an existing issue.
//     ask(identifier, body)                the runner's question to Yoan on the merged task (`linear ask`), a БЛОК.
// The /health and /version.json bodies are taken as JSON with the commit in `commit` (INV-98); the check is that the
// body shows the merge commit.

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY_SRC = read('factory/factory.mjs');

// A namespace import that does not throw, so that a missing module or export fails each test that needs it.
const smoke = await import('../smoke.mjs').catch((e) => ({ __missing: e.message }));
const createSmokeTrigger = (deps) => {
  assert.equal(typeof smoke.createSmokeTrigger, 'function', `factory/smoke.mjs exports createSmokeTrigger (INV-99)${smoke.__missing ? `: ${smoke.__missing}` : ''}`);
  return smoke.createSmokeTrigger(deps);
};

// --- the data ------------------------------------------------------------------------------------------------------------

const API = 'https://invoicely-api-maco.onrender.com/health'; // К1
const WEB = 'https://invoicely-web.onrender.com/version.json'; // К1
const OLD = '3c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f70812'; // the commit staging ran before the merge
const SHA = '8f2e4a1b9c3d5e7f0a1b2c3d4e5f60718293a4b5'; // the merge commit of INV-120
const SHA_B = 'b47c1d2e3f405162738495a6b7c8d9e0f1a2b3c4'; // a later merge (INV-121)
const SHA_C = 'c0ffee4a5b6c7d8e9f00112233445566778899aa'; // the newest merge (INV-122)
const PROJECT = '6f1d2c3b-4a59-4e8d-9c7b-1a2b3c4d5e6f';
const EMAIL = 'smoke.test@invoicely.bg';
const PASSWORD = 'Rv8#qT2m!Lp6';
const COPY = '/Users/yoandimitrov/projects/invoicely/.claude/worktrees/smoke';
const T0 = Date.parse('2026-12-01T22:00:00Z');
const MIN = 60 * 1000;

const merge = (over = {}) => ({ repo: 'invoicely', issue: 'INV-120', sha: SHA, projectId: PROJECT, ...over });

const PASS_OUTPUT = [
  'Running 4 tests using 1 worker',
  '',
  '  ✓  1 [chromium] › e2e/auth.spec.ts:8:7 › S-01 Вход и изход @smoke (3.1s)',
  '  ✓  2 [chromium] › e2e/invoices.spec.ts:12:7 › S-02 Нова фактура за Техномаркет България ЕАД @smoke (6.4s)',
  '  ✓  3 [chromium] › e2e/vat.spec.ts:9:7 › S-03 Справка по ДДС за ноември 2026 @smoke (4.0s)',
  '  ✓  4 [chromium] › e2e/clients.spec.ts:5:7 › S-04 Нов клиент с ЕИК 175074752 @smoke (2.2s)',
  '',
  '  4 passed (16.3s)',
].join('\n');

const S02_ERROR = 'Error: expect(page.getByText(\'Фактура 0000000417 е запазена\')).toBeVisible() failed';
const S02_STEP = 'Запазва фактура 0000000417';
const S03_ERROR = 'Error: page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE at https://invoicely-web.onrender.com/vat/2026-11';
const S03_STEP = 'Отваря справката по ДДС за ноември 2026';

// The output of a red run: S-02 fails, and S-03 too unless s03 is false.
function redOutput({ dump = '', s03 = true } = {}) {
  const lines = [
    'Running 4 tests using 1 worker',
    '',
    '  ✓  1 [chromium] › e2e/auth.spec.ts:8:7 › S-01 Вход и изход @smoke (3.1s)',
    '  ✘  2 [chromium] › e2e/invoices.spec.ts:12:7 › S-02 Нова фактура за Техномаркет България ЕАД @smoke (31.2s)',
    s03 ? '  ✘  3 [chromium] › e2e/vat.spec.ts:9:7 › S-03 Справка по ДДС за ноември 2026 @smoke (8.9s)'
      : '  ✓  3 [chromium] › e2e/vat.spec.ts:9:7 › S-03 Справка по ДДС за ноември 2026 @smoke (4.0s)',
    '  ✓  4 [chromium] › e2e/clients.spec.ts:5:7 › S-04 Нов клиент с ЕИК 175074752 @smoke (2.2s)',
    '',
    '',
    `  1) [chromium] › e2e/invoices.spec.ts:12:7 › S-02 Нова фактура за Техномаркет България ЕАД @smoke › ${S02_STEP} ───`,
    '',
    `    ${S02_ERROR}`,
    '',
    '    Locator: getByText(\'Фактура 0000000417 е запазена\')',
    '    Expected: visible',
    '    Received: <element(s) not found>',
    '    Call log:',
    '      - waiting for getByLabel(\'Имейл\')',
    `      - fill("${EMAIL}")`,
    `      - fill("${PASSWORD}")`,
    '      - waiting for getByText(\'Фактура 0000000417 е запазена\')',
    dump,
    '      40 |     await page.getByRole(\'button\', { name: \'Запази\' }).click();',
    '    > 41 |     await expect(page.getByText(\'Фактура 0000000417 е запазена\')).toBeVisible();',
    '        at /e2e/invoices.spec.ts:41:7',
  ];
  const s03Block = [
    '',
    `  2) [chromium] › e2e/vat.spec.ts:9:7 › S-03 Справка по ДДС за ноември 2026 @smoke › ${S03_STEP} ───`,
    '',
    `    ${S03_ERROR}`,
    '    Call log:',
    `      - navigating to "https://invoicely-web.onrender.com/vat/2026-11", waiting until "load" (as ${EMAIL})`,
    '',
    '        at /e2e/vat.spec.ts:14:16',
  ];
  const summary = s03
    ? ['', '  2 failed',
      '    [chromium] › e2e/invoices.spec.ts:12:7 › S-02 Нова фактура за Техномаркет България ЕАД @smoke',
      '    [chromium] › e2e/vat.spec.ts:9:7 › S-03 Справка по ДДС за ноември 2026 @smoke',
      '  2 passed (48.3s)']
    : ['', '  1 failed',
      '    [chromium] › e2e/invoices.spec.ts:12:7 › S-02 Нова фактура за Техномаркет България ЕАД @smoke',
      '  3 passed (44.1s)'];
  return [...lines, ...(s03 ? s03Block : []), ...summary].join('\n');
}

const RED = { code: 1, output: redOutput() };
const GREEN = { code: 0, output: PASS_OUTPUT };

let tmpRoot;
function accountFile() {
  tmpRoot ??= fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'inv-99-'));
  const file = path.join(tmpRoot, 'staging-test.env');
  fs.writeFileSync(file, `# Тестовият акаунт за staging (INV-94)\nSTAGING_TEST_EMAIL=${EMAIL}\nSTAGING_TEST_PASSWORD=${PASSWORD}\n`);
  return file;
}

const isE2e = (r) => r.cmd === 'pnpm' && r.args.includes('e2e:staging');

// A runner whose staging, processes and Linear are fakes. deployed(elapsedMs) gives what api and web show.
function harness({ deployed = () => ({ api: SHA, web: SHA }), e2e = () => GREEN, issues = [], fetchFails = () => false, onSleep } = {}) {
  let clock = T0;
  const h = { fetches: [], sleeps: [], copies: [], runs: [], ledger: [], logs: [], created: [], comments: [], asks: [] };
  h.elapsed = () => clock - T0;
  const deps = {
    fetchText: async (url) => {
      h.fetches.push({ url, at: clock - T0 });
      if (fetchFails(clock - T0, url)) throw new Error('fetch failed: 502 Bad Gateway');
      const d = deployed(clock - T0);
      if (url === API) return JSON.stringify({ status: 'ok', commit: d.api });
      if (url === WEB) return JSON.stringify({ commit: d.web });
      throw new Error(`unexpected url ${url}`);
    },
    sleep: async (ms) => {
      h.sleeps.push(ms);
      clock += ms;
      if (onSleep) await onSleep(h.sleeps.length, clock - T0, h);
      await new Promise((r) => setImmediate(r));
    },
    now: () => clock,
    prepareCopy: async (sha) => { h.copies.push(sha); return COPY; },
    run: async (cmd, args, opts = {}) => {
      const r = { cmd, args: [...args], cwd: opts.cwd, env: opts.env ?? {}, at: clock - T0 };
      h.runs.push(r);
      if (!isE2e(r)) return { code: 0, output: '' };
      return e2e(h.runs.filter(isE2e).length, r);
    },
    accountFile: accountFile(),
    ledger: (entry) => { h.ledger.push(structuredClone(entry)); },
    log: (text) => { h.logs.push(String(text)); },
    smokeIssues: async () => structuredClone(issues),
    createIssue: async (input) => { h.created.push(structuredClone(input)); return { identifier: `INV-${131 + h.created.length - 1}` }; },
    comment: async (identifier, body) => { h.comments.push({ identifier, body: String(body) }); },
    ask: async (identifier, body) => { h.asks.push({ identifier, body: String(body) }); },
  };
  h.deps = deps;
  h.trigger = createSmokeTrigger(deps);
  h.e2eRuns = () => h.runs.filter(isE2e);
  h.smokeEntries = () => h.ledger.filter((e) => e?.status === 'smoke');
  return h;
}

const T = { timeout: 10000 };
const short = (sha) => sha.slice(0, 7);
const sameCommit = (value, sha) => typeof value === 'string' && value.length >= 7 && sha.startsWith(value);

// --- К1: waiting for the deploy -------------------------------------------------------------------------------------------

test('К1: after a merge in invoicely the runner polls /health and /version.json every 30 s until both show the merge commit', T, async () => {
  // api shows the commit from 1:30, web from 2:30; the first poll gets a 502 (Render waking up).
  const h = harness({
    deployed: (t) => ({ api: t >= 90000 ? SHA : OLD, web: t >= 150000 ? SHA : OLD }),
    fetchFails: (t) => t === 0,
  });
  h.trigger.merged(merge());
  await h.trigger.idle();
  assert.deepEqual([...new Set(h.fetches.map((f) => f.url))].sort(), [API, WEB].sort()); // К1: the two addresses
  assert.ok(h.sleeps.length >= 5, 'К1: it kept polling until 2:30');
  assert.ok(h.sleeps.every((ms) => ms === 30000), `К1: every 30 seconds, got ${h.sleeps}`); // К1: "на всеки 30 секунди"
  assert.equal(h.e2eRuns().length, 1); // К1 then К2: smoke runs once both show it
  assert.ok(h.e2eRuns()[0].at >= 150000, 'К1: not before web shows the commit'); // К1: "докато и двата покажат"
  assert.ok(h.e2eRuns()[0].at <= 180000, 'К1: at the first poll after both show it');
  assert.deepEqual(h.asks, []); // not К5
});

test('К1: api alone showing the commit is not enough', T, async () => {
  const h = harness({ deployed: () => ({ api: SHA, web: OLD }) });
  h.trigger.merged(merge());
  await h.trigger.idle();
  assert.equal(h.e2eRuns().length, 0); // К1: "и двата"
});

test('К1: it gives up after 20 minutes of polling', T, async () => {
  const h = harness({ deployed: () => ({ api: OLD, web: OLD }) });
  h.trigger.merged(merge());
  await h.trigger.idle();
  assert.ok(h.sleeps.every((ms) => ms === 30000)); // К1
  assert.ok(h.elapsed() >= 19.5 * MIN && h.elapsed() <= 20 * MIN, `К1: "до 20 минути", stopped after ${h.elapsed() / 1000} s`);
  assert.equal(h.e2eRuns().length, 0); // К1, К5
});

test('К1: a merge in invoicely-agents starts no smoke check', T, async () => {
  const h = harness();
  h.trigger.merged(merge({ repo: 'invoicely-agents', issue: 'INV-187' }));
  await h.trigger.idle();
  assert.equal(h.fetches.length, 0); // К1: "слее PR в invoicely"
  assert.equal(h.e2eRuns().length, 0);
});

// --- К2: the run ------------------------------------------------------------------------------------------------------------

test('К2: pnpm e2e:staging runs in a separate copy of main on the merge commit, with the account from staging-test.env', T, async () => {
  const h = harness();
  h.trigger.merged(merge());
  await h.trigger.idle();
  assert.deepEqual(h.copies, [SHA]); // К2: "отделно копие на main на същия commit"
  const [run] = h.e2eRuns();
  assert.ok(run, 'К2: pnpm e2e:staging ran');
  assert.deepEqual(run.args, ['e2e:staging']); // К2: `pnpm e2e:staging`
  assert.equal(run.cwd, COPY); // К2: in the copy
  assert.equal(run.env.STAGING_TEST_EMAIL, EMAIL); // К2: from ~/.invoicely/staging-test.env
  assert.equal(run.env.STAGING_TEST_PASSWORD, PASSWORD); // К2
});

test('К2: the email and password are not in the log, the ledger or Linear, on green and on red', T, async () => {
  for (const e2e of [() => GREEN, () => RED]) {
    const h = harness({ e2e });
    h.trigger.merged(merge());
    await h.trigger.idle();
    const out = JSON.stringify([h.logs, h.ledger, h.created, h.comments, h.asks]);
    assert.ok(!out.includes(EMAIL), 'К2: no email in the log, ledger or Linear'); // К2
    assert.ok(!out.includes(PASSWORD), 'К2: no password in the log, ledger or Linear'); // К2
  }
});

test('К2: the runner reads ~/.invoicely/staging-test.env itself', () => {
  assert.match(FACTORY_SRC, /staging-test\.env/); // К2, Agent notes: "Runner-ът го чете и го подава като env на процеса"
});

// --- К3: green --------------------------------------------------------------------------------------------------------------

test("К3: on exit 0 the ledger gets status 'smoke', result 'pass' with the commit, and nothing goes to Linear", T, async () => {
  const h = harness({ e2e: () => GREEN });
  h.trigger.merged(merge());
  await h.trigger.idle();
  const entries = h.smokeEntries();
  assert.equal(entries.length, 1); // К3
  assert.equal(entries[0].result, 'pass'); // К3: result: 'pass'
  assert.ok(sameCommit(entries[0].commit, SHA), `К3: the entry has the commit, got ${entries[0].commit}`); // К3: "с commit-а"
  assert.deepEqual(h.created, []); // К3: "в Linear не се пише нищо"
  assert.deepEqual(h.comments, []); // К3
  assert.deepEqual(h.asks, []); // К3
});

// --- К4: red ----------------------------------------------------------------------------------------------------------------

async function redRun(over = {}) {
  const h = harness({ e2e: () => RED, ...over });
  h.trigger.merged(merge());
  await h.trigger.idle();
  return h;
}

test('К4: on red the runner creates one task in Ready, Urgent, in the merged task\'s project and related to it', T, async () => {
  const h = await redRun();
  assert.equal(h.created.length, 1); // К4
  const [task] = h.created;
  assert.equal(task.state, 'Ready'); // К4: "в Ready"
  assert.equal(task.priority, 1); // К4: Urgent is 1 in Linear's API (0 none, 1 Urgent, 2 High, 3 Normal, 4 Low: issuePriorityValues as quoted on https://withone.ai/knowledge/linear/conn_mod_def%3A%3AGJ4vKTO15B8%3A%3AAUWnWdNXSu6fTwTBGVr3cQ; levels on https://linear.app/docs/priority; read 01.12.2026)
  assert.equal(task.projectId, PROJECT); // К4: "в проекта на слятата задача"
  assert.equal(task.relatedTo, 'INV-120'); // К4: "свързана с нея"
  assert.ok(h.smokeEntries().length >= 1, "Готово е, когато: the ledger has status 'smoke' for the commit");
  assert.ok(h.smokeEntries().every((e) => e.result !== 'pass')); // red is not pass
});

test('К4: the title is "Staging smoke е червен след INV-120: <the failed scenarios>"', T, async () => {
  const { created: [task] } = await redRun();
  assert.ok(task.title.startsWith('Staging smoke е червен след INV-120: '), task.title); // К4
  assert.match(task.title, /S-02/); // К4: the failed scenarios
  assert.match(task.title, /S-03/); // К4
  assert.doesNotMatch(task.title, /S-01|S-04/); // К4: only the failed ones
  const one = await redRun({ e2e: () => ({ code: 1, output: redOutput({ s03: false }) }) });
  assert.equal(one.created[0].title, 'Staging smoke е червен след INV-120: S-02'); // К4: one failed scenario
});

test('К4: the task has the sections of a task and passes sessionGate', T, async () => {
  const { sessionGate } = await import('../documents.mjs');
  const { created: [task] } = await redRun();
  for (const s of ['Защо', 'Какво правим', 'Извън обхвата', 'Как проверявам', 'Готово е, когато']) {
    assert.match(task.description, new RegExp(`^#{1,3} ${s}\\s*$`, 'm'), `К4: section ${s}`); // К4: the sections
  }
  assert.deepEqual(sessionGate({ text: `# INV-131: ${task.title}\n\n${task.description}` }), { action: 'run' }); // К4: "минава sessionGate"
});

test('К4: each failed scenario is a criterion "**КN.** Когато пусна `pnpm e2e:staging`, тогава S-NN минава"', T, async () => {
  const { checksSection } = await import('../documents.mjs');
  const { created: [task] } = await redRun();
  const criteria = (checksSection(`# INV-131: ${task.title}\n\n${task.description}`) ?? '').split('\n').filter((l) => /\*\*К\d+\.\*\*/.test(l));
  assert.equal(criteria.length, 2); // К4: "всеки паднал сценарий е критерий"
  assert.match(criteria[0], /\*\*К1\.\*\* Когато пусна `pnpm e2e:staging`, тогава S-02 минава/); // К4: the example
  assert.match(criteria[1], /\*\*К2\.\*\* Когато пусна `pnpm e2e:staging`, тогава S-03 минава/); // К4
});

test('К4: the text has the failed step and the error, without the email and password', T, async () => {
  const { created: [task] } = await redRun();
  assert.ok(task.description.includes(S02_STEP), 'К4: the failed step of S-02'); // К4: "падналата стъпка"
  assert.ok(task.description.includes(S02_ERROR), 'К4: the error of S-02'); // К4: "и грешката"
  assert.ok(task.description.includes(S03_STEP), 'К4: the failed step of S-03');
  assert.ok(task.description.includes(S03_ERROR), 'К4: the error of S-03');
  assert.ok(!task.description.includes(EMAIL), 'К4: no email'); // К4
  assert.ok(!task.description.includes(PASSWORD), 'К4: no password'); // К4
});

test('К4: a long error is cut to 2000 characters', T, async () => {
  const line = '      <div class="invoice-row">Ред 1: Консултантски услуги за Техномаркет България ЕАД, 12550 евроцента</div>';
  const dump = Array.from({ length: 80 }, () => line).join('\n'); // ~8800 characters of page HTML in the error
  const { created: [task] } = await redRun({ e2e: () => ({ code: 1, output: redOutput({ dump }) }) });
  assert.ok(task.description.includes(S02_ERROR), 'К4: the error is still there'); // К4
  const kept = task.description.split(line).length - 1;
  assert.ok(kept * line.length <= 2000, `К4: "до 2000 знака", kept ${kept * line.length} characters of the dump`); // К4
});

// --- К5: the deploy does not come -------------------------------------------------------------------------------------------

test('К5: when web does not show the commit in 20 minutes, no fix task: a 3-line БЛОК to Yoan in Linear', T, async () => {
  const h = harness({ deployed: () => ({ api: SHA, web: OLD }), e2e: () => RED });
  h.trigger.merged(merge());
  await h.trigger.idle();
  assert.deepEqual(h.created, []); // К5: "задачата за поправка не се създава"
  assert.equal(h.e2eRuns().length, 0); // К5
  assert.equal(h.asks.length, 1); // К5: "праща на Йоан БЛОК"
  assert.equal(h.asks[0].identifier, 'INV-120'); // К5: on the merged task
  const lines = h.asks[0].body.split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 3, `К5: "от 3 реда", got:\n${h.asks[0].body}`); // К5
  assert.match(lines[0], new RegExp(`Деплоят на ${short(SHA)}[0-9a-f]* не дойде на staging за 20 мин\\.`)); // К5: the first line
  assert.match(lines[1], /Render/); // К5: "какво да провери в Render"
  assert.ok(lines[2].length > 10, 'К5: what happens without an answer'); // К5
});

test('К5: the same when api does not show the commit', T, async () => {
  const h = harness({ deployed: () => ({ api: OLD, web: SHA }) });
  h.trigger.merged(merge());
  await h.trigger.idle();
  assert.deepEqual(h.created, []); // К5
  assert.equal(h.asks.length, 1); // К5
  assert.match(h.asks[0].body, /не дойде на staging за 20 мин\./); // К5
});

// --- К6: an open task for the same scenario ---------------------------------------------------------------------------------

const OPEN_S02 = { identifier: 'INV-131', title: 'Staging smoke е червен след INV-118: S-02', state: { type: 'unstarted' } };

test('К6: with an open "Staging smoke е червен…" task for the same scenario, no new task: a line with the new commit in it', T, async () => {
  const h = await redRun({ issues: [OPEN_S02], e2e: () => ({ code: 1, output: redOutput({ s03: false }) }) });
  assert.deepEqual(h.created, []); // К6: "нова не се създава"
  assert.equal(h.comments.length, 1); // К6: "в старата се добавя ред"
  assert.equal(h.comments[0].identifier, 'INV-131'); // К6
  assert.ok(h.comments[0].body.includes(short(SHA)), 'К6: the line has the new commit'); // К6: "с новия commit"
  assert.ok(!h.comments[0].body.includes(EMAIL) && !h.comments[0].body.includes(PASSWORD)); // К2
});

test('К6: a scenario without an open task still gets a new one, the other gets the line', T, async () => {
  const h = await redRun({ issues: [OPEN_S02] });
  assert.equal(h.comments.length, 1); // К6: S-02 has INV-131
  assert.equal(h.comments[0].identifier, 'INV-131');
  assert.equal(h.created.length, 1); // К6, К4: S-03 has none
  assert.match(h.created[0].title, /S-03/); // К4
  assert.doesNotMatch(h.created[0].title, /S-02/); // К6: not again for S-02
});

test('К6: a closed task for the scenario does not count', T, async () => {
  const done = { ...OPEN_S02, state: { type: 'completed' } };
  const canceled = { ...OPEN_S02, identifier: 'INV-129', state: { type: 'canceled' } };
  const h = await redRun({ issues: [done, canceled] });
  assert.equal(h.created.length, 1); // К6: "отворена"
  assert.deepEqual(h.comments, []);
});

// --- К7: several merges -----------------------------------------------------------------------------------------------------

test('К7: three merges one after another: smoke runs once, for the newest commit', T, async () => {
  const h = harness({ deployed: () => ({ api: SHA_C, web: SHA_C }) });
  h.trigger.merged(merge({ issue: 'INV-120', sha: SHA }));
  h.trigger.merged(merge({ issue: 'INV-121', sha: SHA_B }));
  h.trigger.merged(merge({ issue: 'INV-122', sha: SHA_C }));
  await h.trigger.idle();
  assert.equal(h.e2eRuns().length, 1); // К7: "веднъж"
  assert.deepEqual(h.copies, [SHA_C]); // К7: "за най-новия commit"
  assert.equal(h.smokeEntries().length, 1); // К7
  assert.ok(sameCommit(h.smokeEntries()[0].commit, SHA_C)); // К7
  assert.deepEqual(h.asks, []); // К7: the older commits are not a missing deploy (К5)
});

test('К7: a merge while the older one waits for its deploy replaces it, with no БЛОК for the older one', T, async () => {
  // INV-120 waits; on the 2nd poll INV-121 is merged, and staging goes from OLD straight to SHA_B.
  let mergedB = false;
  const h = harness({
    deployed: () => (mergedB ? { api: SHA_B, web: SHA_B } : { api: OLD, web: OLD }),
    onSleep: (n, _t, hh) => { if (n === 2 && !mergedB) { mergedB = true; hh.trigger.merged(merge({ issue: 'INV-121', sha: SHA_B })); } },
  });
  h.trigger.merged(merge());
  await h.trigger.idle();
  assert.deepEqual(h.copies, [SHA_B]); // К7: only the newest
  assert.equal(h.e2eRuns().length, 1); // К7
  assert.deepEqual(h.asks, []); // К7, К5: no "Деплоят на 8f2e4a1 не дойде"
});

test('К7: merges during a running smoke are checked once afterwards, for the newest only', T, async () => {
  let h;
  h = harness({
    deployed: () => ({ api: SHA_C, web: SHA_C }),
    e2e: (n) => {
      if (n === 1) {
        h.trigger.merged(merge({ issue: 'INV-121', sha: SHA_B }));
        h.trigger.merged(merge({ issue: 'INV-122', sha: SHA_C }));
      }
      return GREEN;
    },
  });
  // The first one starts when staging already shows its commit.
  h.deps.fetchText = (orig => async (url) => (h.e2eRuns().length === 0 ? JSON.stringify({ commit: SHA }) : orig(url)))(h.deps.fetchText);
  h.trigger = createSmokeTrigger(h.deps);
  h.trigger.merged(merge());
  await h.trigger.idle();
  assert.deepEqual(h.copies, [SHA, SHA_C]); // К7: SHA_B is never checked
  assert.equal(h.e2eRuns().length, 2); // К7
});

// --- К8: the sessions go on -------------------------------------------------------------------------------------------------

test('К8: merged() returns at once while smoke waits for the deploy', T, async () => {
  const h = harness({ deployed: () => ({ api: OLD, web: OLD }), onSleep: () => new Promise(() => {}) }); // a deploy that never comes and a sleep that never ends
  const r = h.trigger.merged(merge());
  const outcome = await Promise.race([
    Promise.resolve(r).then(() => 'returned'),
    new Promise((res) => setTimeout(() => res('blocked'), 300)),
  ]);
  assert.equal(outcome, 'returned'); // К8: "сесиите на агентите продължават"
});

test('К8: finish starts smoke without awaiting it, and smoke takes no place from maxSessions', () => {
  assert.match(FACTORY_SRC, /from\s*['"]\.\/smoke\.mjs['"]/, 'factory.mjs imports ./smoke.mjs');
  assert.match(FACTORY_SRC, /\bcreateSmokeTrigger\s*\(/, 'factory.mjs creates the trigger');
  const start = FACTORY_SRC.indexOf('async function finish(');
  assert.notEqual(start, -1, 'factory.mjs has finish');
  const finish = FACTORY_SRC.slice(start, FACTORY_SRC.indexOf('\n}\n', start));
  assert.match(finish, /\.merged\s*\(/, 'Agent notes: finish is the place after the merge'); // К1
  assert.doesNotMatch(FACTORY_SRC, /await\s+[\w.]*\.merged\s*\(/, 'К8: smoke is not awaited'); // К8
  const batch = FACTORY_SRC.split('\n').filter((l) => /maxSessionsOf\(config\)/.test(l) && /running/.test(l));
  assert.ok(batch.length >= 1, 'the runnableBatch options are built with maxSessionsOf(config)');
  for (const l of batch) assert.doesNotMatch(l, /smoke/i, 'К8: smoke is not counted in the running sessions'); // К8
});

// --- К9 ---------------------------------------------------------------------------------------------------------------------

test('К9: CI runs node --test factory/test/*.test.mjs, the old tests and these', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // К9: the command
  assert.ok(fs.existsSync(path.join(ROOT, 'factory/test/smoke.test.mjs'))); // К9: the new tests are in the glob
});
