// The smoke check of staging after every merge into invoicely (INV-99). `finish` in factory.mjs calls merged() without
// await; the check goes on in the background, outside the agent sessions and maxSessions:
//   1. it polls api /health and web /version.json every 30 s, up to 20 min, until both show the merge commit (INV-98);
//   2. it runs `pnpm e2e:staging` (the @smoke scenarios, INV-94) in a separate copy of main on that commit, with the
//      test account from ~/.invoicely/staging-test.env as the process's env;
//   3. green: a ledger entry and nothing in Linear. Red: an Urgent task in Ready per new failed scenario set, or a line
//      in the open task of the same scenario. A deploy that does not come in 20 min is a БЛОК for Yoan.
// Only the newest merge is checked: a newer one replaces a merge that still waits for its deploy, and merges during a
// running e2e are checked once afterwards, for the newest only.
// Everything outside (staging, processes, Linear, the clock) comes in deps, so that the tests replace it.
import fs from 'node:fs';

export const STAGING_API = 'https://invoicely-api-maco.onrender.com/health';
export const STAGING_WEB = 'https://invoicely-web.onrender.com/version.json';
export const POLL_MS = 30 * 1000;
export const DEPLOY_WAIT_MS = 20 * 60 * 1000;
export const ERROR_LIMIT = 2000; // characters of the failed steps and errors in a fix task (К4)
export const SMOKE_TITLE = 'Staging smoke е червен';

const short = (sha) => String(sha).slice(0, 7);

// Whether a /health or /version.json body shows the commit: JSON with `commit`, full or abbreviated (at least 7).
export function showsCommit(body, sha) {
  let commit;
  try {
    commit = JSON.parse(body)?.commit;
  } catch {
    return false;
  }
  if (typeof commit !== 'string' || commit.length < 7) return false;
  const c = commit.trim().toLowerCase();
  const s = String(sha).toLowerCase();
  return s.startsWith(c) || c.startsWith(s);
}

// The KEY=value lines of staging-test.env; null when the file or one of the two keys is missing.
export function readAccount(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const env = {};
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
  if (!env.STAGING_TEST_EMAIL || !env.STAGING_TEST_PASSWORD) return null;
  return { STAGING_TEST_EMAIL: env.STAGING_TEST_EMAIL, STAGING_TEST_PASSWORD: env.STAGING_TEST_PASSWORD };
}

// The text with every secret replaced, so that the account never reaches the log, the ledger or Linear (К2).
export function redact(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets.filter(Boolean)) out = out.split(secret).join('***');
  return out;
}

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const SCENARIO = /(?:^|[^\w-])(S-\d+)(?!\d)/;
const DETAIL_HEADER = /^\s*\d+\) .*›/;
const FAILED_COUNT = /^\s*\d+ failed\s*$/;
const OTHER_COUNT = /^\s*\d+ (?:passed|flaky|skipped|did not run|interrupted)\b/;

// The failed scenarios of a Playwright run: [{ id, step, details }] in order, without duplicates. The ids come from the
// "N failed" summary (or the ✘ lines without one); step and details from the scenario's error block.
export function parseFailures(output) {
  const lines = String(output ?? '').replace(ANSI, '').split('\n');
  const ids = [];
  const add = (line) => {
    const id = SCENARIO.exec(line)?.[1];
    if (id && !ids.includes(id)) ids.push(id);
  };
  const summaryAt = lines.findIndex((l) => FAILED_COUNT.test(l));
  if (summaryAt >= 0) {
    for (const line of lines.slice(summaryAt + 1)) {
      if (!line.trim() || OTHER_COUNT.test(line) || FAILED_COUNT.test(line)) break;
      add(line);
    }
  } else {
    for (const line of lines) if (/^\s*[✘×]\s/.test(line)) add(line);
  }
  return ids.map((id) => {
    const at = lines.findIndex((l) => DETAIL_HEADER.test(l) && SCENARIO.exec(l)?.[1] === id);
    if (at < 0) return { id, step: '', details: '' };
    const parts = lines[at].replace(/\s*─+\s*$/, '').split(' › ');
    const named = parts.findIndex((p) => SCENARIO.exec(p)?.[1] === id);
    const step = named >= 0 ? parts.slice(named + 1).join(' › ').trim() : '';
    const body = [];
    for (const line of lines.slice(at + 1)) {
      if (DETAIL_HEADER.test(line) || FAILED_COUNT.test(line)) break;
      body.push(line);
    }
    return { id, step, details: body.join('\n').replace(/^\n+|\s+$/g, '') };
  });
}

const fence = (text) => String(text).replace(/```/g, "'''");

// What a run that names no scenario is called in the title and found by in К6.
const NO_SCENARIO = 'командата не стигна до сценариите';

// The fix task for the failed scenarios (К4): the sections of a task, each scenario a criterion, the failed step and
// the error cut so that all of them together are at most ERROR_LIMIT characters.
export function fixTask({ issue, sha, failures, output = '' }) {
  const ids = failures.map((f) => f.id);
  const title = `${SMOKE_TITLE} след ${issue}: ${ids.length ? ids.join(', ') : NO_SCENARIO}`;
  const room = Math.floor(ERROR_LIMIT / Math.max(failures.length, 1));
  const cut = (text) => (text.length > room ? `${text.slice(0, room - 1)}…` : text);
  const details = failures.length
    ? failures.flatMap((f) => [
      `**${f.id}**${f.step ? `, падналата стъпка: ${f.step}` : ''}`,
      '',
      '```text',
      fence(cut(f.details || '(Playwright не даде подробности)')),
      '```',
      '',
    ])
    : ['Изходът на `pnpm e2e:staging` (краят):', '', '```text', fence(String(output).trim().slice(-ERROR_LIMIT)), '```', ''];
  const criteria = ids.length
    ? ids.map((id, i) => `- **К${i + 1}.** Когато пусна \`pnpm e2e:staging\`, тогава ${id} минава.`)
    : ['- **К1.** Когато пусна `pnpm e2e:staging`, тогава всички сценарии `@smoke` минават.'];
  const description = [
    '## Защо',
    '',
    `Runner-ът пусна smoke сценариите (\`@smoke\`) срещу staging след сливането на ${issue} (commit ${short(sha)}) и те паднаха. Значи потребителски поток на staging е счупен, въпреки че CI беше зелен.`,
    '',
    '## Какво правим',
    '',
    'Намираме защо паднаха сценариите по-долу и поправяме кода, така че да минат срещу staging.',
    '',
    ...details,
    '## Извън обхвата',
    '',
    '- Промени в Render или в `render.yaml`: агентите не пипат Render. Ако причината е в настройките на staging, това е БЛОК за Йоан.',
    '- Да се махне или отслаби сценарий, за да мине.',
    '- Сценариите, които минават.',
    '',
    '## Как проверявам',
    '',
    ...criteria,
    '',
    '## Готово е, когато',
    '',
    '- Всеки критерий горе има тест или е покрит от сценария си, и CI е зелен.',
    '- След сливането runner-ът пуска smoke срещу staging и в дневника има `status: \'smoke\', result: \'pass\'` за commit-а.',
    '',
    '+++ Agent notes',
    '',
    `- Commit-ът на staging при падането: ${sha}. Задачата е създадена от runner-а (INV-99).`,
    '- Тестовият акаунт за staging е само на машината на runner-а; агентите го нямат и не го търсят.',
    '',
    '+++',
  ].join('\n');
  return { title, description };
}

// The open smoke task that already holds a scenario (К6): its title names the scenario, and it is not closed.
const isOpen = (i) => !['completed', 'canceled'].includes(i?.state?.type);
function openTaskFor(id, issues) {
  return issues.find((i) => {
    if (!isOpen(i) || !String(i.title ?? '').startsWith(SMOKE_TITLE)) return false;
    if (!id) return String(i.title).endsWith(NO_SCENARIO);
    return new RegExp(`(?:^|[^\\w-])${id}(?!\\d)`).test(i.title.slice(i.title.indexOf(':') + 1));
  }) ?? null;
}

// The 3 lines to Yoan when the deploy does not come (К5).
export function noDeployBody(sha) {
  return [
    `**Чака:** Деплоят на ${short(sha)} не дойде на staging за 20 мин.`,
    `**Какво да направиш:** в Render виж Events и Logs на invoicely-api и invoicely-web: тръгнал ли е деплоят на ${short(sha)} и защо не е завършил; ако не е тръгнал, пусни Manual Deploy и пиши тук какво намери. Предложение: "пуснах го".`,
    `**Ако не отговориш:** smoke за ${short(sha)} не се пуска; следващото сливане в invoicely пуска smoke за своя commit.`,
  ].join('\n');
}

export function createSmokeTrigger(deps) {
  const urls = [deps.apiUrl ?? STAGING_API, deps.webUrl ?? STAGING_WEB];
  let pending = null;
  let loop = null;

  const start = () => {
    loop = drain().finally(() => {
      loop = null;
      if (pending) start();
    });
  };

  async function drain() {
    while (pending) {
      const m = pending;
      pending = null;
      try {
        await check(m);
      } catch (error) {
        deps.log(`smoke ${short(m.sha)} (${m.issue}): ${String(error?.message ?? error).split('\n')[0].slice(0, 300)}`);
      }
    }
  }

  async function shown(sha) {
    const each = await Promise.all(urls.map(async (url) => {
      try {
        return showsCommit(await deps.fetchText(url), sha);
      } catch {
        return false; // Render asleep or a 502: not shown yet
      }
    }));
    return each.every(Boolean);
  }

  // 'deployed', 'timeout', or 'superseded' when a newer merge came meanwhile (К7).
  async function waitForDeploy(sha) {
    const since = deps.now();
    for (;;) {
      const ok = await shown(sha);
      if (pending) return 'superseded';
      if (ok) return 'deployed';
      if (deps.now() - since >= DEPLOY_WAIT_MS) return 'timeout';
      await deps.sleep(POLL_MS);
      if (pending) return 'superseded';
    }
  }

  async function check(m) {
    const tag = `smoke ${short(m.sha)} (${m.issue})`;
    const waited = await waitForDeploy(m.sha);
    if (waited === 'superseded') {
      deps.log(`${tag}: a newer merge came; only the newest is checked`);
      return;
    }
    if (waited === 'timeout') {
      deps.ledger({ issue: m.issue, status: 'smoke', result: 'no_deploy', commit: m.sha });
      deps.log(`${tag}: staging did not show the commit in 20 min; Yoan is asked`);
      await deps.ask(m.issue, noDeployBody(m.sha));
      return;
    }
    const account = readAccount(deps.accountFile);
    if (!account) {
      deps.ledger({ issue: m.issue, status: 'smoke', result: 'error', commit: m.sha, why: 'no staging test account' });
      deps.log(`${tag}: no STAGING_TEST_EMAIL and STAGING_TEST_PASSWORD in staging-test.env; smoke does not run`);
      return;
    }
    const hide = (text) => redact(text, Object.values(account));
    let dir;
    try {
      dir = await deps.prepareCopy(m.sha);
    } catch (error) {
      const why = hide(String(error?.message ?? error).split('\n')[0]).slice(0, 300);
      deps.ledger({ issue: m.issue, status: 'smoke', result: 'error', commit: m.sha, why });
      deps.log(`${tag}: the smoke copy is not ready: ${why}`);
      return;
    }
    deps.log(`${tag}: staging runs the commit; pnpm e2e:staging starts`);
    const run = await deps.run('pnpm', ['e2e:staging'], { cwd: dir, env: account });
    if (run.code === 0) {
      deps.ledger({ issue: m.issue, status: 'smoke', result: 'pass', commit: m.sha });
      deps.log(`${tag}: green`);
      return;
    }
    const output = hide(run.output);
    const failures = parseFailures(output);
    const ids = failures.map((f) => f.id);
    deps.ledger({ issue: m.issue, status: 'smoke', result: 'fail', commit: m.sha, code: run.code ?? null, failed: ids });
    deps.log(`${tag}: red (${ids.join(', ') || `exit ${run.code}`})`);
    await report(m, failures, output);
  }

  // К4 and К6: a line in the open task of a scenario, a new task for the rest.
  async function report(m, failures, output) {
    const issues = (await deps.smokeIssues()) ?? [];
    const keys = failures.length ? failures.map((f) => f.id) : [null];
    const lines = new Map();
    const fresh = [];
    for (const id of keys) {
      const open = openTaskFor(id, issues);
      if (!open) {
        if (id) fresh.push(failures.find((f) => f.id === id));
        continue;
      }
      lines.set(open.identifier, [...(lines.get(open.identifier) ?? []), id ?? NO_SCENARIO]);
    }
    for (const [identifier, ids] of lines) {
      await deps.comment(identifier, `Smoke е пак червен на ${short(m.sha)} (след ${m.issue}): ${ids.join(', ')}.`);
      deps.log(`smoke ${short(m.sha)}: ${ids.join(', ')} already in ${identifier}; a line is added`);
    }
    const noOpen = keys[0] === null && lines.size === 0;
    if (!fresh.length && !noOpen) return;
    const { title, description } = fixTask({ issue: m.issue, sha: m.sha, failures: fresh, output });
    const created = await deps.createIssue({ title, description, state: 'Ready', priority: 1, projectId: m.projectId ?? null, relatedTo: m.issue });
    deps.log(`smoke ${short(m.sha)}: fix task ${created?.identifier ?? '(not created)'}: ${title}`);
  }

  return {
    merged(m) {
      if (m?.repo !== 'invoicely' || !m.sha) return;
      pending = m;
      if (!loop) start();
    },
    async idle() {
      while (loop) await loop;
    },
  };
}
