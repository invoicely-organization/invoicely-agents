// Pure helpers for the runner, kept apart so they can be tested without Claude, git or GitHub.

// --- Sessions ---

// "You've hit your 5-hour limit · resets 3:20am (Europe/Sofia)" gives the next local time it resets.
export function parseLimitReset(text, now = new Date()) {
  const match = /hit your [^\n]*?limit[^\n]*?resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text ?? '');
  if (!match) return null;
  let hour = Number(match[1]) % 12;
  if (match[3].toLowerCase() === 'pm') hour += 12;
  const reset = new Date(now);
  reset.setHours(hour, match[2] ? Number(match[2]) : 0, 0, 0);
  if (reset <= now) reset.setDate(reset.getDate() + 1);
  return reset;
}

// The Max limit in the words Claude Code itself uses (on 25.11 CI said "Credit balance is too low"), or an
// overloaded API: none of these is the agent's fault, so the step waits and runs again instead of failing. Only the
// CLI's own wording: a report about adding a rate limit to /login is not the limit.
export function isLimitText(text) {
  return /hit your [^\n]*limit|usage limit reached|credit balance is too low|rate_limit_error|overloaded_error|API Error: (429|529)\b/i.test(text ?? '');
}

// When to try again after a limit: the reset Claude gave, or in an hour when it gave none.
export function retryAt(text, now = new Date()) {
  return parseLimitReset(text, now) ?? new Date(now.getTime() + 60 * 60 * 1000);
}

export function findPrUrl(text) {
  const match = /https:\/\/github\.com\/[^\s)\]]+\/pull\/\d+/.exec(text ?? '');
  return match ? match[0] : null;
}

export function fillTemplate(template, vars) {
  return template.replace(/\{([A-Z_]+)\}/g, (whole, key) => (key in vars ? vars[key] : whole));
}

// The argv runSession passes to `claude` for a role's session: a continued one resumes `resume`, a new one gets
// `sessionId` up front. --setting-sources project,local keeps Yoan's ~/.claude/settings.json out of the session: its
// Read denies (node_modules, lockfiles) would otherwise become sandbox read denies and stop `pnpm install` (INV-70).
export function sessionArgs({ role, prompt, pluginDir, sandboxFile, resume, sessionId, budget, tools = [] }) {
  const start = resume ? ['--resume', resume] : sessionId ? ['--session-id', sessionId] : [];
  return [
    '-p', prompt, ...start,
    '--agent', `invoicely-agents:${role}`, '--plugin-dir', pluginDir, '--settings', sandboxFile, '--setting-sources', 'project,local',
    '--permission-mode', 'acceptEdits', '--output-format', 'json',
    ...(budget == null ? [] : ['--max-budget-usd', String(budget)]),
    ...(tools.length ? ['--allowedTools', ...tools] : []),
  ];
}

// Claude Code keeps a project's sessions in ~/.claude/projects/<path with every non-alphanumeric as ->.
export function sessionDirName(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

// Where Claude Code keeps a session's transcript; a session without one cannot be resumed.
export function transcriptFile(home, cwd, id) {
  return `${home}/.claude/projects/${sessionDirName(cwd)}/${id}.jsonl`;
}

// The JSON result of `claude -p --output-format json`; plain text when Claude stopped before it.
export function parseResult(stdout) {
  const lines = (stdout ?? '').trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const json = JSON.parse(line);
      if (json && typeof json === 'object' && 'result' in json) {
        return { text: String(json.result ?? ''), isError: Boolean(json.is_error), sessionId: json.session_id ?? null, costUsd: json.total_cost_usd ?? null, turns: json.num_turns ?? null };
      }
    } catch {
      // not JSON, keep looking
    }
  }
  return { text: stdout ?? '', isError: true, sessionId: null, costUsd: null, turns: null };
}

// Every session ends its last message with one line "RESULT: <kind>"; what comes before it is the report.
// DONE: the step is done. QUESTION: a question for Yoan. TEST_WRONG: the implementer says a test is wrong.
// KEEP: test-author keeps a test the implementer called wrong, and says why.
const KINDS = ['DONE', 'QUESTION', 'TEST_WRONG', 'KEEP'];
export function parseOutcome(text) {
  const lines = (text ?? '').trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 5; i -= 1) {
    const match = /^\s*\**RESULT:?\**\s*:?\s*([A-Z_]+)\b/.exec(lines[i]);
    if (match && KINDS.includes(match[1])) return { kind: match[1], report: lines.slice(0, i).join('\n').trim() };
  }
  return { kind: null, report: (text ?? '').trim() };
}

// limit: wait and resume the same session; error: Claude failed; question: a question for Yoan (also a session that
// ended without a RESULT line, so nothing is lost); done, test_wrong, keep: the step's outcome. A session that ended
// with a RESULT line finished, whatever its report says.
export function classify({ isError, text }) {
  if (isError) return isLimitText(text) ? 'limit' : 'error';
  const { kind } = parseOutcome(text);
  if (kind) return kind.toLowerCase();
  return isLimitText(text) ? 'limit' : 'question';
}

export function minutesBetween(start, end) {
  return Math.round((end - start) / 60000);
}

// --- Questions to Yoan (INV-95) ---

// An agent ends its question with three lines in Bulgarian, one sentence each. The last line of each label counts:
// the agent's own lines come after anything it quoted.
const QUESTION_LABELS = { question: 'ВЪПРОС', propose: 'ПРЕДЛАГАМ', noAnswer: 'БЕЗ ОТГОВОР' };
export function questionLines(report) {
  const lines = (report ?? '').split('\n');
  const found = {};
  for (const [key, label] of Object.entries(QUESTION_LABELS)) {
    const pattern = new RegExp(`^[\\s>*_-]*${label}:[*_]*\\s*(.*?)\\s*$`);
    const text = lines.map((l) => pattern.exec(l)?.[1]).filter((t) => t !== undefined).at(-1);
    if (!text) return null;
    found[key] = text;
  }
  return found;
}

// The question comment: the three lines on top, the whole report folded in "Подробности" below them.
export function questionBody({ mention = '', question, propose, noAnswer, report = '' }) {
  const head = [
    `${mention ? `${mention} ` : ''}**Въпрос:** ${question}`,
    `**Предлагам:** ${propose}`,
    `**Без отговор:** ${noAnswer}`,
    'Отговори тук с "да", "не" или с друго.',
  ].join('\n');
  const details = (report ?? '').trim();
  return details ? `${head}\n\n+++ Подробности\n\n${details}\n\n+++` : head;
}

export const QUESTION_RETRY_MESSAGE = [
  'Your question did not reach Yoan: your report does not end with the three lines he reads on his phone.',
  'Keep your report, and end your final message with these three lines in Bulgarian, one short sentence each, each on its own line, then the same RESULT line:',
  'ВЪПРОС: <the question, answerable with "да" or "не" where possible>',
  'ПРЕДЛАГАМ: <your proposed answer>',
  'БЕЗ ОТГОВОР: <what happens if nobody answers>',
].join('\n');

// What the runner does with an agent's question: the comment for Yoan, or, the first time the three lines are
// missing, one more run of the same agent with an instruction to add them.
export function questionStep({ report, retried = false, mention = '', noAnswer = 'задачата стои.' }) {
  const lines = questionLines(report);
  if (lines) return { action: 'ask', body: questionBody({ mention, ...lines, report }) };
  if (!retried) return { action: 'retry', message: QUESTION_RETRY_MESSAGE };
  return {
    action: 'ask',
    body: questionBody({ mention, question: 'агентът спря без ясен въпрос', propose: 'прочети "Подробности" и пиши тук какво да направи.', noAnswer, report }),
  };
}

// --- GitHub ---

// The review check, also when it comes from the shared workflow ("review / review").
export function isReviewCheck(name) {
  return /(^|\/\s*)review$/i.test((name ?? '').trim());
}

// `gh pr checks --json name,bucket` gives pass, fail, pending, skipping or cancel per check. The review check is
// left out: its verdict is read from the review itself. No other checks counts as pending, or as pass once the
// review is in (a repo whose only workflow is the review, such as invoicely before its CI).
export function checksVerdict(checks, { emptyIs = 'pending' } = {}) {
  const own = (checks ?? []).filter((c) => !isReviewCheck(c.name));
  if (own.length === 0) return emptyIs;
  if (own.some((c) => c.bucket === 'fail' || c.bucket === 'cancel')) return 'fail';
  if (own.some((c) => c.bucket === 'pending')) return 'pending';
  return 'pass';
}

export function failedChecks(checks) {
  return (checks ?? []).filter((c) => !isReviewCheck(c.name) && (c.bucket === 'fail' || c.bucket === 'cancel')).map((c) => c.name);
}

// The hidden line the review job writes at the end of every review: <!-- invoicely-review verdict=PASS sha=abc cost=0.42 -->
// The last one counts: the job strips comment markers from the reviewer's text, and the real marker comes after it.
export function reviewMarker(body) {
  const match = [...(body ?? '').matchAll(/<!--\s*invoicely-review\s+([^>]*?)\s*-->/g)].at(-1);
  if (!match) return null;
  const fields = Object.fromEntries(match[1].split(/\s+/).map((pair) => pair.split('=')).filter((p) => p.length === 2));
  if (!fields.verdict) return null;
  return { verdict: fields.verdict, sha: fields.sha ?? null, costUsd: Number(fields.cost) || 0 };
}

// The review of the PR's head: the newest one by the review job whose marker names that commit. Anyone may comment
// on a public repo's PR, so only reviews by the job's own account count.
export function reviewOfHead(reviews, headSha, author = 'github-actions[bot]') {
  const ofHead = (reviews ?? [])
    .filter((r) => r.user?.login === author)
    .map((r) => ({ ...r, marker: reviewMarker(r.body) }))
    .filter((r) => r.marker && r.marker.sha === headSha);
  return ofHead.at(-1) ?? null;
}

// The review's text for the implementer and for Linear: the body without the marker and the cost line.
export function reviewText(body) {
  return (body ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/\n<sub>[^\n]*<\/sub>\s*$/, '').trim();
}

// The finding lines of a review ("- critical path:12 - ..."), for the summary in Linear.
export function findingLines(text) {
  return (text ?? '').split('\n').map((l) => l.trim()).filter((l) => /^- (blocking|critical|warning|info)\b/i.test(l));
}

// What the implementer gets in a fix round: the review's findings, the red checks, or a conflict with main.
export function fixMessage({ round, maxRounds, review, failed = [], conflict = null }) {
  return [
    `Fix round ${round} of ${maxRounds} on your PR.`,
    ...(review ? [`The reviewer did not pass it. Its review:\n\n${review}`] : []),
    ...(failed.length ? [`These CI checks failed: ${failed.join(', ')}. Run the same checks here to see why.`] : []),
    ...(conflict ? [`main moved on and the PR conflicts with it. The runner started the merge of main into your branch; git left conflict markers in: ${conflict.join(', ')}. Resolve them so that both sides' changes stay, and run the tests. Do not run git commands yourself: the runner commits the merge.`] : []),
    'Fix every blocking and critical finding and every failed check, in this worktree, under the same rules as before: do not change the tests. If a finding says a test is wrong, or you think so, end with RESULT: TEST_WRONG and the reason. If a finding needs Yoan, end with RESULT: QUESTION.',
    'Do not commit or push: the runner does that. End with what you changed (in Bulgarian, at most 5 lines) and RESULT: DONE.',
  ].join('\n\n');
}

// What the runner does with a PR that waits for its review, from what GitHub shows now. Pure, so it can be tested.
// task: the queue item (pushedSha, reviewSince, rerunAt, reviewReruns, waitUntil, limitWaits, needsReviewRerun).
// view: gh pr view (state, headRefOid, mergeable). checks: gh pr checks, or null when GitHub did not answer.
// reviews: the PR's reviews. Returns { action, ... }:
//   finish, closed, wait, merge-main, rerun { set }, limit-wait { until }, question { text }, fix { review, failed },
//   merge { sha }, ask { why }.
export function reviewDecision({ task, view, checks, reviews, now = Date.now(), limitUntil = 0, timeoutMinutes = 150, maxLimitWaits = 8 }) {
  if (view.state === 'MERGED') return { action: 'finish' };
  if (view.state === 'CLOSED') return { action: 'closed' };
  const waited = (now - Date.parse(task.reviewSince ?? new Date(now).toISOString())) / 60000;
  const late = waited >= timeoutMinutes;
  const waitOrAsk = (why) => (late ? { action: 'ask', why } : { action: 'wait' });
  // GitHub may still show the head before the runner's push for a few seconds: never act on an old head.
  if (task.pushedSha && view.headRefOid !== task.pushedSha) return waitOrAsk('PR-ът не показва последния push на runner-а');
  if (view.mergeable === 'CONFLICTING') return { action: 'merge-main' };
  if (!checks) return waitOrAsk('GitHub не показва проверките на PR-а');
  const reviewCheck = checks.find((c) => isReviewCheck(c.name));
  if (task.needsReviewRerun) {
    if (reviewCheck?.bucket === 'pending') return { action: 'wait' };
    return { action: 'rerun', set: { needsReviewRerun: undefined } };
  }
  const review = reviewOfHead(reviews, view.headRefOid);
  const recentlyRerun = task.rerunAt && now - Date.parse(task.rerunAt) < 10 * 60 * 1000;
  // A red CI is fixed first: the review job waits for the checks and does not run on a red build.
  if (!review && checksVerdict(checks) === 'fail') return { action: 'fix', failed: failedChecks(checks) };
  const rerunOnce = (why) => (task.reviewReruns ? { action: 'ask', why } : { action: 'rerun', set: { reviewReruns: 1 } });
  if (!review || reviewCheck?.bucket === 'pending' || recentlyRerun) {
    if (!review && reviewCheck && reviewCheck.bucket !== 'pending' && !recentlyRerun) return rerunOnce('job-ът review свърши, без да напише ревю');
    return late ? rerunOnce('ревюто не дойде') : { action: 'wait' };
  }
  const { verdict } = review.marker;
  if (verdict === 'LIMIT') {
    // Not a failure: the reviewer runs again once the Max limit resets, and the implementer is not woken.
    if (!task.waitUntil) {
      if ((task.limitWaits ?? 0) >= maxLimitWaits) return { action: 'ask', why: `лимитът на Max не се поднови след ${maxLimitWaits} опита` };
      return { action: 'limit-wait', until: new Date(Math.max(limitUntil, now + 60 * 60 * 1000)).toISOString() };
    }
    if (Date.parse(task.waitUntil) > now) return { action: 'wait' };
    return { action: 'rerun', set: { waitUntil: undefined } };
  }
  if (verdict === 'ERROR') return rerunOnce('ревюто не завърши');
  const text = reviewText(review.body);
  if (verdict === 'QUESTION') return { action: 'question', text, reviewEntry: review };
  if (verdict !== 'PASS') return { action: 'fix', review: text, failed: failedChecks(checks), reviewEntry: review };
  const ci = checksVerdict(checks, { emptyIs: 'pass' });
  if (ci === 'pending') return late ? { action: 'ask', why: 'CI не свърши', reviewEntry: review } : { action: 'wait', reviewEntry: review };
  if (ci === 'fail') return { action: 'fix', failed: failedChecks(checks), reviewEntry: review };
  return { action: 'merge', sha: view.headRefOid, reviewEntry: review };
}

// --- Money ---

// Claude's total_cost_usd is what the whole session has cost so far, also after --resume. So the entry of a resumed
// run holds the session's running total in sessionCostUsd. entryCosts turns the ledger into what each entry itself
// cost, in ledger order. A review's cost is its own. Old entries (before INV-47) have only costUsd.
export function entryCosts(entries) {
  const totals = new Map();
  return entries.map((e) => {
    if (e.status === 'review') return Number(e.costUsd) || 0;
    const value = e.sessionCostUsd ?? e.costUsd;
    if (value == null || !Number.isFinite(Number(value))) return 0;
    const total = Number(value);
    if (!e.session) return total;
    const before = totals.get(e.session);
    totals.set(e.session, total);
    return before !== undefined && total >= before ? Math.round((total - before) * 1e6) / 1e6 : total;
  });
}

// What a task has cost since it was taken from Ready: { sessions, reviews, total } in API dollars.
export function taskCost(entries, issue, since) {
  const costs = entryCosts(entries);
  const sum = { sessions: 0, reviews: 0 };
  entries.forEach((e, i) => {
    if (e.issue !== issue || (since && (!e.ended || Date.parse(e.ended) < Date.parse(since)))) return;
    if (e.status === 'review') sum.reviews += costs[i];
    else sum.sessions += costs[i];
  });
  return { ...sum, total: sum.sessions + sum.reviews };
}

// Yoan's answer to a task over its cap: "спри" stops it, a bare "продължи" goes on, anything else goes on with his
// words passed to the agent. The u flag makes the word boundaries work for Cyrillic ("спринт" is not "спри").
export function budgetAnswer(text) {
  const t = (text ?? '').trim();
  if (/(^|[^\p{L}])спри([^\p{L}]|$)/iu.test(t)) return 'stop';
  return /^продължи[\s.!]*$/iu.test(t) ? 'continue' : 'continue-with-note';
}

// --- The queue ---

// The next step to run: the first task that is not waiting for its review and not waiting for a limit to reset.
export function nextRunnable(queue, now = new Date()) {
  return queue.find((t) => t.stage !== 'review' && !(t.waitUntil && Date.parse(t.waitUntil) > now.getTime())) ?? null;
}

// --- The summary in Linear ---

const usd = (n) => `$${n.toFixed(2)}`;

// The comment when the PR is merged: what was done, the PR, what the review caught, what it cost.
export function summaryBody({ pr, report, reviews, cost, minutes }) {
  const caught = reviews.filter((r) => r.verdict !== 'PASS');
  const reviewLines = caught.length === 0
    ? ['Ревюто мина от първия път, без забележки.']
    : caught.flatMap((r) => [`Кръг ${r.round}: ${r.verdict}`, ...r.findings.slice(0, 5).map((f) => `  ${f}`)]);
  // From 60 minutes on, the time is shown in hours and minutes, without a zero part (INV-69).
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const time = hours === 0 ? `${minutes} мин.` : rest === 0 ? `${hours} ч.` : `${hours} ч ${rest} мин.`;
  return [
    `**Готово и слято.** PR: ${pr}`,
    '',
    '**Какво е направено**',
    report || '(агентът не даде резюме; виж PR-а)',
    '',
    '**Какво хвана ревюто**',
    ...reviewLines,
    '',
    `**Цена:** ${usd(cost.total)} (сесии ${usd(cost.sessions)}, ревю ${usd(cost.reviews)}), по API цена; на Max е дял от лимита.${minutes ? ` Време: ${time}` : ''}`,
  ].join('\n');
}

// --- One writer for the status of the runner's tasks ---

// What the runner does with the Linear status of a task in its queue. In the queue means In Progress, or In Review
// while its PR is with the reviewer. Backlog or Canceled means Yoan stopped it. A "Чака Йоан" left over from a
// question that is gone is replaced, with a note. Done is left as it is.
export function statusAction(task, state) {
  const want = task.stage === 'review' ? 'In Review' : 'In Progress';
  if (state.type === 'backlog' || state.type === 'canceled') return { action: 'remove' };
  if (state.name === 'Чака Йоан') return { action: 'set', want, note: true };
  if (state.name === 'Ready' || (state.name !== want && ['In Progress', 'In Review'].includes(state.name))) return { action: 'set', want, note: false };
  return { action: 'none' };
}

// --- A stopped task put back in Ready (INV-73) ---

// A task Yoan stopped goes on where it stopped only when its copy is still on disk and its PR, if it has one, is
// open; otherwise it starts over as a new task. prState is gh's state of stopped.pr, or null when it has no PR.
export function stoppedTaskPlan({ stopped, copyExists, prState }) {
  if (!copyExists) return 'restart';
  if (stopped.pr && prState !== 'OPEN') return 'restart';
  return 'resume';
}

// The queue entry of a new task: stage tests, no sessions, nothing from an earlier run.
export function newQueueEntry(task, { branch, brief, since }) {
  return { ...task, branch, brief, stage: 'tests', since, sessions: {} };
}

// --- The runner as a launchd service (INV-49) ---

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// A LaunchAgent that keeps the runner going: at login, after a crash and after it exits for new code. caffeinate
// keeps the Mac awake while the runner runs.
export function servicePlist({ label, node, script, cwd, logFile, pathEnv, home }) {
  const args = ['/usr/bin/caffeinate', '-i', node, script, 'queue', 'run'].map((a) => `      <string>${xml(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xml(label)}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>WorkingDirectory</key>
    <string>${xml(cwd)}</string>
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>
      <string>${xml(pathEnv)}</string>
      <key>HOME</key>
      <string>${xml(home)}</string>
      <key>INVOICELY_SERVICE</key>
      <string>1</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>60</integer>
    <key>StandardOutPath</key>
    <string>${xml(logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${xml(logFile)}</string>
  </dict>
</plist>
`;
}
