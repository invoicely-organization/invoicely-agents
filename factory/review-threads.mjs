import { SEVERITY_WORDS, findingLevel, scoreText } from './review-score.mjs';
// The review's notes in GitHub (INV-102): every note of the reviewer gets the implementer's answer as the bot's reply in
// its thread, a fixed one is resolved, a wrong fix is reopened, and at PASS the rest is closed, the warnings become a
// Linear task and the bot's last comment on the PR is the summary. Pure functions, apart from readThreads and
// runThreadActions, which get GitHub's GraphQL as a function (the runner's, as the bot).
//
// A thread is a node of GitHub's GraphQL pullRequest.reviewThreads:
//   { id, isResolved, path, line, comments: { nodes: [{ author: { login }, body, createdAt }] } }

export const BOT = 'invoicely-agent-bot[bot]';
export const MERGED_BY = 'invoicely-agent-bot';
export const ACCEPTED_AT_PASS = 'Прието при PASS';
export const NO_ANSWER = 'Без отговор от implementer-а';
// The implementer gets one reminder for the notes it did not answer; the second attempt without a line is final (К3).
export const ANSWER_ATTEMPTS = 2;

// GitHub gives an App's login as "name[bot]" in REST and may give it as "name" in GraphQL: both count.
const sameLogin = (a, b) => String(a ?? '').replace(/\[bot\]$/, '') === String(b ?? '').replace(/\[bot\]$/, '');
const commentsOf = (thread) => thread?.comments?.nodes ?? [];
const isBotComment = (c, bot) => sameLogin(c?.author?.login, bot);

const THREADS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id isResolved path line comments(first:100){nodes{author{login} body createdAt}}} pageInfo{hasNextPage endCursor}}}}}`;
const REPLY_MUTATION = 'mutation($threadId:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){comment{id}}}';
const RESOLVE_MUTATION = 'mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}';
const REOPEN_MUTATION = 'mutation($threadId:ID!){unresolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}';

// The PR's review threads, every page; [] when GitHub refuses, so the round and the merge go on (К8).
export async function readThreads({ graphql, owner, repo, number, log = () => {} }) {
  const threads = [];
  let after = null;
  try {
    for (let page = 0; page < 20; page += 1) {
      const data = await graphql(THREADS_QUERY, { owner, repo, number, ...(after ? { after } : {}) });
      const list = data?.repository?.pullRequest?.reviewThreads;
      threads.push(...(list?.nodes ?? []));
      if (!list?.pageInfo?.hasNextPage) break;
      after = list.pageInfo.endCursor;
    }
    return threads;
  } catch (error) {
    log(`the review threads of PR #${number} could not be read: ${String(error?.message ?? error).split('\n')[0]}`);
    return [];
  }
}

// A finding line of the review's text: "- critical path/to/file.ts:12 - ...".
const FINDING = new RegExp(`^\\s*-\\s+(${SEVERITY_WORDS})(?![\\w-])\\s*(.*)$`, 'i');
const WHERE = /^([^\s:]+):(\d+)\s+[-–]\s+(.+)$/;

function findings(reviewText) {
  const out = [];
  for (const raw of String(reviewText ?? '').split('\n')) {
    const match = FINDING.exec(raw);
    if (!match) continue;
    const [, severity, rest] = match;
    const where = WHERE.exec(rest.trim());
    out.push({
      // The level by today's names (critical, nitNow, nit, suggestion); an old word maps to its new level.
      severity: findingLevel(raw),
      path: where ? where[1] : null,
      line: where ? Number(where[2]) : null,
      text: where ? where[3].trim() : rest.trim(),
      raw: raw.trim().replace(/^-\s+/, ''),
    });
  }
  return out;
}

// The notes the implementer answers in a fix round, numbered from 1: every unresolved thread, then every finding of
// the review's text without a thread at its path and line (К9).
export function reviewNotes({ threads = [], reviewText = '', bot = BOT }) {
  const notes = [];
  for (const t of threads) {
    if (t.isResolved) continue;
    const text = commentsOf(t).filter((c) => !isBotComment(c, bot)).map((c) => String(c.body ?? '').trim()).filter(Boolean).join('\n\n');
    notes.push({ n: notes.length + 1, threadId: t.id, path: t.path ?? null, line: t.line ?? null, text });
  }
  for (const f of findings(reviewText)) {
    if (f.path && threads.some((t) => t.path === f.path && Number(t.line) === f.line)) continue;
    notes.push({ n: notes.length + 1, threadId: null, path: f.path, line: f.line, text: f.raw });
  }
  return notes;
}

const FORMAT = [
  'Answer every note with a line of its own in your final message, before your summary, exactly in one of these two forms (the runner reads them strictly):',
  'БЕЛЕЖКА <n>: поправено: <what you changed, in Bulgarian>',
  'БЕЛЕЖКА <n>: не е поправено: <why, in Bulgarian>',
];

// The notes for the implementer's message, with the answer format and an example.
export function notesBlock(notes) {
  if (!notes?.length) return '';
  const where = (note) => (note.path ? ` (${note.path}${note.line ? `:${note.line}` : ''})` : '');
  return [
    "The reviewer's notes, numbered. The runner posts your line for each as the bot's reply in the note's thread on GitHub and resolves the thread when it says \"поправено\"; a \"не е поправено\" thread stays open for the reviewer.",
    ...FORMAT,
    'For example:',
    'БЕЛЕЖКА 1: поправено: политиката проверява company_id = current_company()',
    'БЕЛЕЖКА 2: не е поправено: ролята app не пише в audit_log; пише тригерът',
    '',
    ...notes.map((note) => `БЕЛЕЖКА ${note.n}${where(note)}${note.threadId ? '' : ', in the review text'}:\n${note.text}\n`),
  ].join('\n').trim();
}

const ANSWER = /^БЕЛЕЖКА (\d+): (поправено|не е поправено): (\S.*)$/;

// The implementer's answer lines, read strictly; for the same note the last line wins.
export function noteAnswers(report) {
  const byNumber = new Map();
  for (const raw of String(report ?? '').split('\n')) {
    const match = ANSWER.exec(raw.trim());
    if (!match) continue;
    const n = Number(match[1]);
    byNumber.set(n,{ n, fixed: match[2] === 'поправено', text: match[3].trim() });
  }
  return [...byNumber.values()];
}

// What the runner does after the implementer's fix round (К1, К2, К3, К9): a reminder for the missing lines while
// attempts are left, otherwise the replies, the resolves and one comment for the notes without a thread.
export function answerStep({ notes = [], report = '', sha = '', attempt = 1 }) {
  const answers = new Map(noteAnswers(report).map((a) => [a.n, a]));
  const missing = notes.map((note) => note.n).filter((n) => !answers.has(n));
  if (missing.length && attempt < ANSWER_ATTEMPTS) {
    const names = missing.map((n) => `БЕЛЕЖКА ${n}`).join(', ');
    const example = missing[0];
    return {
      action: 'remind', missing,
      message: [
        `Your report has no answer line for ${names}. Add a line for each of them now, in your final message, and keep the rest of your report.`,
        ...FORMAT,
        `For example: БЕЛЕЖКА ${example}: поправено: <какво промени>`,
        'If you change code for them, run the tests again. End with RESULT: DONE.',
      ].join('\n'),
    };
  }
  const short = String(sha ?? '').slice(0, 7);
  const actions = [];
  const general = [];
  for (const note of notes) {
    const a = answers.get(note.n);
    const body = !a ? NO_ANSWER : a.fixed ? `Поправено в ${short}: ${a.text}` : `Не е поправено: ${a.text}`;
    if (note.threadId) {
      actions.push({ kind: 'reply', threadId: note.threadId, body });
      if (a?.fixed) actions.push({ kind: 'resolve', threadId: note.threadId });
    } else {
      general.push(`- ${note.text}\n  ${body}`);
    }
  }
  if (general.length) {
    actions.push({ kind: 'comment', body: [`Бележките от текста на ревюто (без нишка), след кръга в ${short}:`, '', ...general].join('\n') });
  }
  return { action: 'reply', actions };
}

// A resolved thread in which someone other than the bot wrote after the bot's reply: the reviewer says the fix is not
// right, so the runner reopens it and the implementer gets it in the next round (К4).
export function reopenActions({ threads = [], bot = BOT }) {
  return threads
    .filter((t) => {
      if (!t.isResolved) return false;
      const comments = commentsOf(t);
      const last = comments.at(-1);
      return Boolean(last) && !isBotComment(last, bot) && comments.slice(0, -1).some((c) => isBotComment(c, bot));
    })
    .map((t) => ({ kind: 'reopen', threadId: t.id }));
}

// The threads whose last answer of the bot is "Поправено в …" or "Не е поправено: …" (К7).
export function tally({ threads = [], bot = BOT }) {
  let fixed = 0;
  let rejected = 0;
  for (const t of threads) {
    const last = commentsOf(t).filter((c) => isBotComment(c, bot)).map((c) => String(c.body ?? '')).filter((b) => /^(Поправено в |Не е поправено:)/.test(b)).at(-1);
    if (!last) continue;
    if (last.startsWith('Поправено в ')) fixed += 1;
    else rejected += 1;
  }
  return { fixed, rejected };
}

// The nits of the review's text ("- nit …", "- nit-now …"; "- warning …" in older reviews): { path, line, text } each.
export function reviewWarnings(reviewText) {
  return findings(reviewText).filter((f) => f.severity === 'nit' || f.severity === 'nitNow').map(({ path, line, text }) => ({ path, line, text }));
}

const sentence = (text) => String(text ?? '').trim().replace(/[.。]+$/, '');

// The Linear task for the warnings left at PASS (К6), in the template's sections; null without warnings.
export function debtIssue({ issue, pr, warnings = [], projectId = null }) {
  if (!warnings?.length) return null;
  const where = (w) => (w.path ? `\`${w.path}${w.line ? `:${w.line}` : ''}\`` : 'кода от PR-а');
  const description = [
    '## Защо', '',
    `Ревюто на ${issue} мина (PASS), но reviewer-ът остави ${warnings.length} предупреждения. Те не спряха сливането, затова се следят тук, за да не се забравят. PR: ${pr}`, '',
    '## Какво правим', '',
    ...warnings.map((w) => `* ${where(w)}: ${sentence(w.text)}.`), '',
    '## Извън обхвата', '',
    `* Всичко друго в кода на ${issue}: тук са само предупрежденията от ревюто.`, '',
    '## Критерии за приемане', '',
    ...warnings.map((w, i) => `* **К${i + 1}.** Когато reviewer-ът прегледа ${where(w)} отново, тогава предупреждението "${sentence(w.text)}" вече не важи.`), '',
    '## Готово е, когато', '',
    `* К1–К${warnings.length} имат тестове или проверка, всеки с номера си.`,
    '* CI е зелен и reviewer-ът е отбелязал критериите "изпълнен".', '',
    '+++ Agent notes', '',
    `* Предупрежденията са от последното ревю на ${pr}.`, '',
    '+++',
  ].join('\n');
  return { title: `Дълг от ревюто на ${issue}`, description, state: 'Backlog', projectId };
}

// The bot's last comment on the PR before the merge ("Какво правим" т. 5).
export function summaryComment({ rounds, fixed, rejected, warnings, debt = null, score = null }) {
  return `Ревю: ${score === null ? '' : `оценка ${scoreText(score)}, `}${rounds} кръга. Бележки: ${fixed} поправени, ${rejected} отхвърлени с причина, ${warnings} дребни (nit)${debt ? ` в ${debt}` : ''}. Слива: ${MERGED_BY}.`;
}

// At PASS every open thread is closed with "Прието при PASS"; the summary comes last (К5, К7).
export function passActions({ threads = [], summary }) {
  const actions = [];
  for (const t of threads) {
    if (t.isResolved) continue;
    actions.push({ kind: 'reply', threadId: t.id, body: ACCEPTED_AT_PASS }, { kind: 'resolve', threadId: t.id });
  }
  if (summary) actions.push({ kind: 'comment', body: summary });
  return actions;
}

// Runs the actions in order; GitHub refusing one is logged and the next one runs, so nothing here stops a round or
// a merge (К8).
export async function runThreadActions({ actions = [], graphql, comment, log = () => {} }) {
  for (const action of actions) {
    try {
      if (action.kind === 'reply') await graphql(REPLY_MUTATION, { threadId: action.threadId, body: action.body });
      else if (action.kind === 'resolve') await graphql(RESOLVE_MUTATION, { threadId: action.threadId });
      else if (action.kind === 'reopen') await graphql(REOPEN_MUTATION, { threadId: action.threadId });
      else if (action.kind === 'comment') await comment(action.body);
    } catch (error) {
      log(`GitHub refused the ${action.kind}${action.threadId ? ` of thread ${action.threadId}` : ''}: ${String(error?.message ?? error).split('\n')[0]}`);
    }
  }
}
