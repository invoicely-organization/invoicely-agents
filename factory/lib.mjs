import { findingLevel } from './review-score.mjs';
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
// model, when set, overrides the model of the agent file (INV-97 К7).
export function sessionArgs({ role, prompt, pluginDir, sandboxFile, resume, sessionId, budget, tools = [], model = null, addDirs = [] }) {
  const start = resume ? ['--resume', resume] : sessionId ? ['--session-id', sessionId] : [];
  return [
    '-p', prompt, ...start,
    '--agent', `invoicely-agents:${role}`, '--plugin-dir', pluginDir, '--settings', sandboxFile, '--setting-sources', 'project,local',
    ...(model ? ['--model', model] : []),
    '--permission-mode', 'acceptEdits', '--output-format', 'json',
    ...(budget == null ? [] : ['--max-budget-usd', String(budget)]),
    ...(tools.length ? ['--allowedTools', ...tools] : []),
    // Folders outside the task's copy that the session may read (the knowledge folder, knowledge.mjs).
    // They are for reading only: Edit and Write are refused there by rule, not by the prompt's word alone (Bash is
    // kept out by sandbox.json's denyWrite).
    ...addDirs.flatMap((dir) => ['--add-dir', dir]),
    ...(addDirs.length ? ['--disallowedTools', ...addDirs.flatMap((dir) => [`Edit(/${dir}/**)`, `Write(/${dir}/**)`])] : []),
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
  const json = resultLine(stdout);
  if (json) return { text: String(json.result ?? ''), isError: Boolean(json.is_error), sessionId: json.session_id ?? null, costUsd: json.total_cost_usd ?? null, turns: json.num_turns ?? null };
  return { text: stdout ?? '', isError: true, sessionId: null, costUsd: null, turns: null };
}

// The last line of the output that is the JSON result, or null.
function resultLine(stdout) {
  const lines = (stdout ?? '').trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const json = JSON.parse(line);
      if (json && typeof json === 'object' && 'result' in json) return json;
    } catch {
      // not JSON, keep looking
    }
  }
  return null;
}

// The two files of a session in the logs folder, named as the log always was: task, role, start time (INV-195 К3).
export function sessionFiles({ logsDir, issue, role, started }) {
  const base = `${logsDir.replace(/\/+$/, '')}/${issue}-${role}-${started.toISOString().replace(/[:.]/g, '-')}`;
  return { resultFile: `${base}.result.json`, logFile: `${base}.log` };
}

export const UNREADABLE_MESSAGE = 'You were interrupted: the runner could not read the result of your session (its output was cut off). Your work is kept; do not redo it. Write your final message again, the report and the RESULT line.';

// A session that exited with 0 but left no readable JSON result (INV-195): its output was cut, not its work. The same
// session is resumed once (К4); when the resumed one is unreadable too, it is an error as before (К5). null: settled as
// today (a readable result, or an exit code other than 0).
export function unreadableResult({ code, stdout, bytes, tries = 0 }) {
  if (code !== 0 || resultLine(stdout)) return null;
  if (tries >= 1) return { action: 'error' };
  return { action: 'resume', entry: { status: 'unreadable_result', bytes }, message: UNREADABLE_MESSAGE };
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

// --- The runner does not wait for Yoan (INV-96) ---

// Every comment the runner writes in Linear is short: the rest is in the PR.
export const LINEAR_COMMENT_LIMIT = 800;
export function linearText(body) {
  const text = String(body ?? '');
  return text.length <= LINEAR_COMMENT_LIMIT ? text : `${text.slice(0, LINEAR_COMMENT_LIMIT - 1)}…`;
}

// One line of at most `max` characters.
const clip = (text, max) => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};

// The agent's line "БЛОК: <въпросът>; проверих: <източниците>" (the last one), or null when there is none or either
// part is empty. A БЛОК is the only question that stops a task for Yoan.
export function blockLine(report) {
  const found = (report ?? '').split('\n').map((l) => /^[\s>*_-]*БЛОК:[*_]*\s*(.*?)\s*$/.exec(l)?.[1]).filter((t) => t !== undefined).at(-1);
  const m = found === undefined ? null : /^(.*?);\s*проверих:\s*(.*)$/i.exec(found);
  if (!m || !m[1].trim() || !m[2].trim()) return null;
  return { question: m[1].trim(), checked: m[2].trim() };
}

// The comment of every question to Yoan: the mention first, at most 5 lines, at most 800 characters, the PR link
// when there is one. head names the first line ("Въпрос", or "БЛОК"/"Чака" for the runner's own stops).
export function blockBody({ mention = '', question, propose, noAnswer, checked = '', pr = '', head = 'Въпрос' }) {
  const max = checked ? 140 : 200;
  const lines = [
    `${mention ? `${mention} ` : ''}**${head}:** ${clip(question, max)}`,
    `**Предлагам:** ${clip(propose, max)}`,
    `**Без отговор:** ${clip(noAnswer, max)}`,
    ...(checked ? [`**Проверих:** ${clip(checked, max)}`] : []),
    pr ? `PR: ${pr}` : 'Отговори тук с "да", "не" или с друго.',
  ];
  return linearText(lines.join('\n'));
}

// How many questions without БЛОК the runner sends back with the sources before the agent goes on with its own
// proposal (К3: the third one is not sent back).
export const SELF_DECIDE_TIMES = 2;

// What the runner does when an agent ends with a question. asked: the questions of this task the runner already
// answered itself. sources: selfDecideMessage(docs) from documents.mjs.
//   { action: 'ask', body }        a БЛОК line: the comment for Yoan (К2);
//   { action: 'self', message }    no БЛОК, asked < 2: the same session decides from the sources (К1);
//   { action: 'propose', message } no БЛОК, asked >= 2: the session goes on with its own ПРЕДЛАГАМ (К3).
export function questionStep({ report, asked = 0, mention = '', sources = '', pr = '' }) {
  const lines = questionLines(report);
  const block = blockLine(report);
  if (block) {
    return {
      action: 'ask',
      body: blockBody({
        mention, question: lines?.question ?? block.question, propose: lines?.propose ?? 'няма предложение.',
        noAnswer: lines?.noAnswer ?? 'задачата стои.', checked: block.checked, pr,
      }),
    };
  }
  if (asked < SELF_DECIDE_TIMES) return { action: 'self', message: sources };
  const own = lines?.propose ? `your own proposal: "${lines.propose}"` : 'the answer you think is right';
  return {
    action: 'propose',
    message: [
      `The runner already sent your questions back ${asked} times; this one is not sent back. Go on with ${own}, and finish the same instructions.`,
      'Write in your summary ("резюме") that you decided it yourself, what you decided and why, so that the reviewer and Yoan see it.',
    ].join('\n'),
  };
}

// Fix rounds before a PR goes to Yoan: 3, then 2 more the runner gives by itself (К5).
export const MAX_ROUNDS = 5;

// What the runner does when a PR is not PASS with green CI. round: the fix round about to start.
export function roundStep({ round, pr, mention = '', review = null, failed = [], conflict = null, ciLog = '' }) {
  if (round <= MAX_ROUNDS) return { action: 'fix', message: fixMessage({ round, maxRounds: MAX_ROUNDS, review, failed, conflict, ciLog }) };
  return {
    action: 'ask',
    body: blockBody({
      mention, head: 'БЛОК',
      question: `ревюто или CI на PR-а не минават след ${MAX_ROUNDS} кръга поправки.`,
      propose: 'прочети последното ревю в PR-а и пиши тук коя забележка е по-важна, или "поемам".',
      noAnswer: 'PR-ът остава отворен и не се слива.',
      checked: failed?.length ? `червени проверки: ${failed.join(', ')}` : '',
      pr,
    }),
  };
}

// A reviewer's question: the К1 message goes under the PR description it reads, and the review runs again (К4).
export function reviewQuestionStep({ prBody, message }) {
  return { prBody: `${prBody ?? ''}\n\n## Указание на runner-а към reviewer-а\n\n${message}\n`, set: { needsReviewRerun: true } };
}

// Over budget: the cap grows by the initial budget up to 3 times it; only above that Yoan is asked (К7).
export function budgetStep({ budgetUsd, initialUsd }) {
  const top = 3 * initialUsd;
  if (budgetUsd >= top) return { action: 'ask' };
  return { action: 'raise', budgetUsd: Math.min(budgetUsd + initialUsd, top) };
}

// A stuck review runs once more by itself; stuck again, it goes to Yoan (К8).
export function reviewStuckStep({ reruns = 0 }) {
  return reruns < 1 ? { action: 'rerun' } : { action: 'ask' };
}

// After the merge every task is Done; a UI task gets the label for Yoan's morning check (К9).
export function mergedStep({ ui }) {
  return { state: 'Done', addLabels: ui ? ['Сутрешна проверка'] : [] };
}

// The agent's whole report, as a PR comment (К10). GitHub refuses a comment over about 65 536 characters.
export function prReportBody({ issue, report, title = 'Отчетът на агентите' }) {
  const text = String(report ?? '').trim() ? String(report) : '(няма отчет)';
  const head = `## ${title} (${issue})\n\n`;
  const room = 65000 - head.length;
  return `${head}${text.length <= room ? text : `${text.slice(0, room - 6)}\n\n[...]`}`;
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
  // score and the counts come with reviews written since 01.12.2026 (factory/review-score.mjs); older ones have none.
  const base = { verdict: fields.verdict, sha: fields.sha ?? null, costUsd: Number(fields.cost) || 0 };
  if (fields.score === undefined) return base;
  const num = (key) => Number(fields[key]) || 0;
  return { ...base, score: Number(fields.score), critical: num('critical'), nitNow: num('nitnow'), nit: num('nit'), suggestion: num('suggestion') };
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

// Whether an earlier review of this PR (of another commit than the head) already failed for nits only: then the nits
// of the next review are accepted (review-score.mjs). Only reviews by the job's own account count.
export function nitsWereSentBack(reviews, headSha, author = 'github-actions[bot]') {
  return (reviews ?? [])
    .filter((r) => r.user?.login === author)
    .map((r) => reviewMarker(r.body))
    .some((m) => m && m.sha !== headSha && m.verdict === 'FAIL' && m.score !== undefined && m.critical === 0);
}

// Whether the nits left at PASS become a Linear task "Дълг от ревюто". Off unless config.json says debtTasks: true:
// a task per review's leftovers bred more of the same (01.12.2026: 188 -> 193 -> 197).
export const wantsDebtTask = (config) => config?.debtTasks === true;

// The review's text for the implementer and for Linear: the body without the marker and the cost line.
export function reviewText(body) {
  return (body ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/\n<sub>[^\n]*<\/sub>\s*$/, '').trim();
}

// The finding lines of a review ("- critical path:12 - ..."), for the summary in Linear.
export function findingLines(text) {
  return (text ?? '').split('\n').map((l) => l.trim()).filter((l) => findingLevel(l) !== null);
}

// What the implementer gets in a fix round: the review's findings, the red checks, or a conflict with main.
export function fixMessage({ round, maxRounds, review, failed = [], conflict = null, ciLog = '' }) {
  return [
    `Fix round ${round} of ${maxRounds} on your PR.`,
    ...(review ? [`The reviewer did not pass it. Its review:\n\n${review}`] : []),
    ...(failed.length && ciLog ? [`These CI checks failed: ${failed.join(', ')}. The failed lines of their CI log:\n\n${ciLog}`] : []),
    ...(failed.length && !ciLog ? [`These CI checks failed: ${failed.join(', ')}. Run the same checks here to see why.`] : []),
    ...(conflict ? [`main moved on and the PR conflicts with it. The runner started the merge of main into your branch; git left conflict markers in: ${conflict.join(', ')}. Resolve them so that both sides' changes stay, and run the tests. Do not run git commands yourself: the runner commits the merge.`] : []),
    'Fix every critical finding, every nit marked nit-now and every failed check; a plain nit you fix when it is quick, a suggestion is yours to take or leave. Do it in this worktree, under the same rules as before: do not change the tests. If a finding says a test is wrong, or you think so, end with RESULT: TEST_WRONG and the reason. If a finding needs a decision, decide it from the task, its documents, the law (lex.bg) and НАП (nra.bg) and say so in your summary; only a critical question none of them settles ends with a "БЛОК:" line and RESULT: QUESTION.',
    'Do not commit or push: the runner does that. End with what you changed (in Bulgarian, at most 5 lines) and RESULT: DONE.',
  ].join('\n\n');
}

// --- A conflict with main after a session (INV-186) ---

// The conflict messages the same session gets before the runner merges main again and starts a new session.
export const MAX_CONFLICT_TRIES = 3;

// The message about the conflict only (К1): nothing about putting files back, which would undo the merge.
export function conflictMessage(files) {
  return [
    `The merge of main into your branch still has conflicts in: ${files.join(', ')}.`,
    'Resolve them in the content of each file: keep both sides\' changes, and remove every conflict marker line (lines starting with <<<<<<<, ======= or >>>>>>>).',
    'Do not revert or remove other files, and do not run git commands: the runner marks the files resolved and commits the merge.',
    'Then run the tests and finish the same instructions, ending with the RESULT line.',
  ].join(' ');
}

// The message for files outside the role, as guardFailed has always given it.
export function violationMessage(violations) {
  return `The runner's check of your changes found files outside your role: ${violations.join('; ')}. Put them back as they were (git checkout or delete new files) and finish the same instructions without them, ending with the RESULT line.`;
}

// What the same session gets after a step: the files outside the role as today, and the conflict as its own sentence
// (К1, К4).
export function guardMessage({ violations = [], conflicts = [] }) {
  return [
    ...(violations.length ? [violationMessage(violations)] : []),
    ...(conflicts.length ? [conflictMessage(conflicts)] : []),
  ].join('\n\n');
}

// Each side of a file is cut at this length, so that the message stays within what a command line takes.
const SIDE_LIMIT = 60000;
const side = (text) => (text.length <= SIDE_LIMIT ? text : `${text.slice(0, SIDE_LIMIT)}\n[... cut at ${SIDE_LIMIT} characters]`);

// The new implementer session's message: both versions of every file in conflict (К2).
export function freshConflictMessage(sides) {
  return [
    'The runner merged main into your branch, and git left conflicts it did not resolve. An earlier session could not resolve them in three tries; you start fresh.',
    `Files in conflict: ${sides.map((s) => s.file).join(', ')}. For each one, both versions follow: as on your branch and as in main.`,
    ...sides.map((s) => [
      `### ${s.file}`,
      `On your branch (git show :2:${s.file}):\n\n\`\`\`\n${side(s.branch)}\n\`\`\``,
      `In main (git show :3:${s.file}):\n\n\`\`\`\n${side(s.main)}\n\`\`\``,
    ].join('\n\n')),
    'Write each file so that both sides\' changes stay, with no conflict marker line (lines starting with <<<<<<<, ======= or >>>>>>>). Do not revert or remove other files, and do not run git commands: the runner marks the files resolved and commits the merge.',
    'Run the tests, and end with what you changed (in Bulgarian, at most 5 lines) and RESULT: DONE.',
  ].join('\n\n');
}

// What the runner does with a conflict still unresolved after a session. tries: the conflict messages already sent to
// the same session; fresh: the session was the new one started after the runner merged main again.
//   { action: 'retry', message }  the same session again (К1);
//   { action: 'fresh', message }  a new implementer session with both versions (К2);
//   { action: 'ask', body }       a БЛОК for Yoan with the PR link (К3).
export function conflictStep({ files, tries, fresh = false, sides = [], pr, mention = '' }) {
  if (fresh) {
    const lines = [
      `${mention ? `${mention} ` : ''}**БЛОК: конфликт с main в ${clip(files.join(', '), 400)}.**`,
      '**Предлагам:** реши конфликта в PR-а и пиши тук "продължи", или пиши как да се слеят двете страни.',
      '**Без отговор:** PR-ът остава отворен и не се слива.',
      pr ? `PR: ${pr}` : 'Отговори тук с "продължи" или с друго.',
    ];
    return { action: 'ask', body: linearText(lines.join('\n')) };
  }
  if (tries < MAX_CONFLICT_TRIES) return { action: 'retry', message: conflictMessage(files) };
  return { action: 'fresh', message: freshConflictMessage(sides) };
}

// --- A conflict with main in test files (INV-187) ---

// Each kind of conflict in words (Какво правим 3): who deleted the file and who changed it.
const CONFLICT_WORDS = {
  UU: 'changed on this branch and changed in main',
  AA: 'added on this branch and added in main',
  DU: 'deleted on this branch and changed in main',
  UD: 'changed on this branch and deleted in main',
  AU: 'added on this branch, and main has a conflict with it',
  UA: 'added in main, and this branch has a conflict with it',
  DD: 'deleted on this branch and deleted in main',
};

function testConflictSection(d) {
  const deleted = d.branch === null || d.main === null;
  return [
    `### ${d.file}: ${CONFLICT_WORDS[d.kind] ?? 'changed on both sides'}`,
    d.branch === null ? 'On this branch: the file is deleted.' : `On this branch (git show :2:${d.file}):\n\n\`\`\`\n${side(d.branch)}\n\`\`\``,
    d.main === null ? 'In main: the file is deleted.' : `In main (git show :3:${d.file}):\n\n\`\`\`\n${side(d.main)}\n\`\`\``,
    d.mainDiff ? `What main changed (the diff from the merge base to main):\n\n\`\`\`diff\n${side(d.mainDiff)}\n\`\`\`` : 'What main changed: no diff (see main\'s version above).',
    ...(deleted ? ['Choose one: "stays deleted" (delete the file, and carry main\'s change to where its content went, such as the test that replaced it) or "comes back" (write the file again, with both sides\' changes).'] : []),
  ].join('\n\n');
}

// test-author's message for the conflict files it owns (К3, К4): each file in words, both versions and what main
// changed; no conflict markers, which git left only in the file itself.
export function testConflictMessage(details) {
  return [
    'main moved on and the runner merged it into your branch. git could not merge the files below by itself. They are tests, which the implementer may not write, so they are yours to resolve.',
    `Files in conflict: ${details.map((d) => d.file).join(', ')}.`,
    ...details.map(testConflictSection),
    'Write each file changed on both sides so that both sides\' changes stay, with no conflict marker line (the lines git starts with seven "<", "=" or ">" signs). For a file one side deleted, make the choice above and say it in your summary.',
    'Change no other file and run no git command: the runner marks the files resolved, gives the implementer the conflicts in its own files, if any, and commits the merge once.',
    'Run the tests you changed, and end with what you decided for each file (in Bulgarian, at most 5 lines) and RESULT: DONE.',
  ].join('\n\n');
}

// For the implementer's turn: its files one side deleted and the other changed, in words with both versions and the
// choice (Какво правим 3); git left no markers in them. '' when there are none.
export function deletedConflictNote(details) {
  const deleted = details.filter((d) => d.branch === null || d.main === null);
  if (!deleted.length) return '';
  return [
    `One side deleted these files and the other changed them; git left no markers in them, so they count as resolved by what you leave in the copy: ${deleted.map((d) => d.file).join(', ')}.`,
    ...deleted.map(testConflictSection),
  ].join('\n\n');
}

// Who resolves the conflicts still open (Какво правим 4, К5): test-author first, then the implementer, then nobody and
// the runner commits the merge. owners: conflictOwners' result.
export function conflictTurn(owners) {
  const tests = owners?.['test-author'] ?? [];
  const code = owners?.implementer ?? [];
  if (tests.length) return { role: 'test-author', files: tests };
  if (code.length) return { role: 'implementer', files: code };
  return { role: null };
}

// What the runner does with test-author's conflict files still unresolved (К6). tries: the conflict messages
// test-author already got.
//   { action: 'retry', message }  test-author again;
//   { action: 'ask', body }       after 3 tries, a БЛОК for Yoan with the PR link.
export function testConflictStep({ files, details = [], tries, pr, mention = '' }) {
  if (tries < MAX_CONFLICT_TRIES) return { action: 'retry', message: testConflictMessage(details) };
  const lines = [
    `${mention ? `${mention} ` : ''}**БЛОК: конфликт с main в ${clip(files.join(', '), 400)}.**`,
    `**Предлагам:** test-author не реши конфликта в тестовете след ${MAX_CONFLICT_TRIES} опита; реши го в PR-а и пиши тук "продължи", или пиши как да се слеят двете страни.`,
    '**Без отговор:** PR-ът остава отворен и не се слива.',
    pr ? `PR: ${pr}` : 'Отговори тук с "продължи" или с друго.',
  ];
  return { action: 'ask', body: linearText(lines.join('\n')) };
}

// --- The runner's restart for new code (INV-186) ---

// The longest the runner waits for running sessions before it stops them and restarts (К5).
export const RESTART_WAIT_MS = 5 * 60 * 1000;

// What runQueue does when factory/ changed in main: wantedSince is when it saw the change (null: no change).
export function restartStep({ wantedSince, now, running }) {
  if (wantedSince == null) return { action: 'run' };
  const waited = new Date(now).getTime() - new Date(wantedSince).getTime();
  if (running > 0 && waited < RESTART_WAIT_MS) return { action: 'drain' };
  return { action: 'restart', stop: running, ...(running > 0 ? { line: `restart: ${running} sessions stopped after 5 min` } : {}) };
}

// The queue item of a session stopped for the restart: the same step and sessions, resumed with `message` (К6).
export function interruptedItem(item, message) {
  return { ...item, message };
}

// --- Yoan's answers (INV-186) ---

// The runner reads the answers from Linear at least this often, whatever runs (К8).
export const ANSWER_POLL_MS = 60 * 1000;

// The queue with the answered task first, marked to start before the others as soon as a place frees (К8).
export function answerFirst(queue, issue) {
  const item = queue.find((t) => t.issue === issue);
  if (!item) return queue;
  return [{ ...item, resumeNow: true }, ...queue.filter((t) => t !== item)];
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
  // The review job decides alone, so its check and the merge always agree: nits alone fail a review once, and the
  // job passes the next one with the nits left (review-pr.mjs, nitsWereSentBack).
  if (verdict !== 'PASS') return { action: 'fix', review: text, failed: failedChecks(checks), reviewEntry: review };
  const ci = checksVerdict(checks, { emptyIs: 'pass' });
  if (ci === 'pending') return late ? { action: 'ask', why: 'CI не свърши', reviewEntry: review } : { action: 'wait', reviewEntry: review };
  if (ci === 'fail') return { action: 'fix', failed: failedChecks(checks), reviewEntry: review };
  return { action: 'merge', sha: view.headRefOid, reviewEntry: review };
}

// --- The last fix round in the PR (INV-191) ---

const DONE_HEADING = '## Какво е направено';
const TESTS_HEADING = '## Тестове (test-author)';

// The PR description with the section "## Какво е направено" (down to the runner's next heading, "## Тестове
// (test-author)") holding `report`, as openPr writes it; the rest byte for byte as it was (К1). null when there is
// nothing to write: an empty report (К3) or a description without the section. null: the description is not edited.
export function replaceDoneSection(body, report) {
  const text = String(report ?? '').trim();
  const prBody = String(body ?? '');
  if (!text) return null;
  const head = `${DONE_HEADING}\n`;
  // The heading on a line of its own: "## Какво е направено досега" in a document is not the section.
  let start = prBody.startsWith(head) ? 0 : prBody.indexOf(`\n${head}`);
  if (start === -1) return null;
  if (!prBody.startsWith(head)) start += 1;
  const end = prBody.indexOf(`\n${TESTS_HEADING}`, start + head.length - 1);
  if (end === -1) return null;
  return `${prBody.slice(0, start)}${DONE_HEADING}\n\n${text}\n${prBody.slice(end)}`;
}

// What the runner does with a fix decision of reviewDecision (К4, К6, К8): a red check while main has a commit the
// branch lacks merges main first, once per red check (`merged`: main was merged in for it already); the merge is not a
// fix round, so `set` never holds `round` (К5).
export function redCiStep({ issue, failed = [], mainAhead, merged = false }) {
  if (!failed?.length || !mainAhead || merged) return { action: 'fix' };
  return { action: 'merge-main', line: `${issue}: main merged in before a fix round (${failed.join(', ')})`, set: { mainMergedForRed: true } };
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

// A task may run a step when it is not waiting for its review and not waiting for a limit to reset.
const isRunnable = (t, now) => t.stage !== 'review' && !(t.waitUntil && Date.parse(t.waitUntil) > now.getTime());

// The next step to run: the first runnable task.
export function nextRunnable(queue, now = new Date()) {
  return queue.find((t) => isRunnable(t, now)) ?? null;
}

// --- Sessions at once (INV-97) ---

// Sessions the runner runs at once when config.json does not say (К9).
export const DEFAULT_MAX_SESSIONS = 5;

export function maxSessionsOf(config) {
  const max = config?.maxSessions;
  return Number.isInteger(max) && max >= 1 ? max : DEFAULT_MAX_SESSIONS;
}

// The tasks that may start a step now: runnable, not one with a step in progress (running), one per task, up to max
// sessions in all, and none before the shared Claude limit resets (limitUntil, ms or Date). Taken in turn: the scan
// starts after the last running task in the queue and wraps around, so a task that just ended a step lets the waiting
// ones go first (К1: the fourth task starts as soon as one ends). With nothing running it starts at the head, as
// nextRunnable does. A task to go on at once (resumeNow: Yoan's answer, INV-186 К8) is taken before the turn. Returned
// in queue order.
export function runnableBatch(queue, { now = new Date(), running = new Set(), max = DEFAULT_MAX_SESSIONS, limitUntil = 0 } = {}) {
  if (now.getTime() < new Date(limitUntil || 0).getTime()) return [];
  const room = max - running.size;
  const after = queue.reduce((at, t, i) => (running.has(t.issue) ? i + 1 : at), 0);
  const taken = new Set(running);
  const picked = new Set();
  const turn = [...queue.slice(after), ...queue.slice(0, after)];
  for (const t of [...turn.filter((t) => t.resumeNow), ...turn.filter((t) => !t.resumeNow)]) {
    if (picked.size >= room) break;
    if (taken.has(t.issue) || !isRunnable(t, now)) continue;
    taken.add(t.issue);
    picked.add(t);
  }
  return queue.filter((t) => picked.has(t));
}

export function sessionsLine(count) {
  return `${count} ${count === 1 ? 'session' : 'sessions'} running`;
}

// The ledger entry of a wait for the Claude limit: when it resets and how many sessions run (К4).
export function limitWaitEntry({ until, running }) {
  return { status: 'limit_wait', until: new Date(until).toISOString(), running };
}

// `factory status`: one line per running session, with its task, role and whole minutes (К5).
export function statusLines(sessions, now = new Date()) {
  return (sessions ?? []).map((s) => {
    const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(s.startedAt)) / 60000));
    return `${s.issue} ${s.role} ${Number.isNaN(minutes) ? '?' : minutes} min`;
  });
}

// The model for the implementer's hard fix rounds (К7); test-author, the design-reviewer and the reviewer stay on the
// agent file's model.
export const FABLE_MODEL = 'claude-fable-5-2';
export const FABLE_FROM_ROUND = 4;

// The --model of a session, or null for the agent file's model. round: the fix round as roundStep counts it.
export function sessionModel({ role, round }) {
  return role === 'implementer' && Number(round) >= FABLE_FROM_ROUND ? FABLE_MODEL : null;
}

// --- The summary in Linear ---

const usd = (n) => `$${n.toFixed(2)}`;

// The first sentence of the report, as one line of at most 200 characters (К10). Headings and list marks are skipped.
export function firstSentence(report) {
  const line = String(report ?? '').split('\n').filter((l) => !/^\s*#/.test(l))
    .map((l) => l.replace(/^[\s>*_-]+/, '').replace(/\*\*/g, '').trim()).find(Boolean);
  if (!line) return '(агентът не даде резюме; виж PR-а)';
  return clip(line.split(/(?<=[.!?])\s+(?=["„(]?[A-ZА-Я])/u)[0], 200);
}

// The comment when the PR is merged, at most 5 lines (К10): the PR, one sentence, the review rounds, cost and time.
// The findings and the whole report are in the PR.
export function summaryBody({ pr, report, reviews, cost, minutes }) {
  // From 60 minutes on, the time is shown in hours and minutes, without a zero part (INV-69).
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const time = hours === 0 ? `${minutes} мин.` : rest === 0 ? `${hours} ч.` : `${hours} ч ${rest} мин.`;
  const rounds = (reviews ?? []).length;
  return linearText([
    `Слято: ${pr}`,
    firstSentence(report),
    `Ревю: ${rounds} ${rounds === 1 ? 'кръг' : 'кръга'}, забележките са в PR-а`,
    `Цена: ${usd(cost.total)} (сесии ${usd(cost.sessions)}, ревю ${usd(cost.reviews)}), по API цена.${minutes ? ` Време: ${time}` : ''}`,
  ].join('\n'));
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
