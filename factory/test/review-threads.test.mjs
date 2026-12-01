import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sessionGate } from '../documents.mjs';

// INV-102: the review's notes in GitHub get an answer and are resolved; the warnings left at PASS become a task.
//
// Contract (the task names the file, factory/review-threads.mjs, and asks for pure functions; test-author sets the rest).
// A thread is a node of GitHub's GraphQL `pullRequest.reviewThreads`, as GitHub gives it:
//   { id, isResolved, path, line, comments: { nodes: [{ author: { login }, body, createdAt }] } }
// graphql(query, vars) -> Promise<data>  the runner's GitHub GraphQL call as the bot; it gives `data` and throws on an
//   API error. The mutations are named in the query: resolveReviewThread, unresolveReviewThread,
//   addPullRequestReviewThreadReply; the thread's id is in the query or the variables.
// BOT = 'invoicely-agent-bot[bot]' (the runner's GitHub App), the reviewer writes as 'github-actions[bot]'.
//
// factory/review-threads.mjs
//   readThreads({ graphql, owner, repo, number, log }) -> Promise<thread[]>  the PR's review threads; on an API error
//     it logs and gives [] (К8).
//   reviewNotes({ threads, reviewText }) -> note[]  what the implementer answers in a fix round, numbered from 1:
//     first every unresolved thread, in the given order: { n, threadId, path, line, text }, text carrying the thread's
//     comments other than the bot's (so a reopened thread shows the reviewer's new comment, К4); then every finding line
//     of the review text ("- <severity> <path>:<line> - ...") that has no thread at the same path and line:
//     { n, threadId: null, path, line, text } (К9).
//   notesBlock(notes) -> string  the notes for the implementer's message: "БЕЛЕЖКА <n>" and the text of each, and the
//     answer format with an example.
//   noteAnswers(report) -> Array<{ n, fixed, text }>  the implementer's lines, read strictly, one per line:
//       "БЕЛЕЖКА <n>: поправено: <какво>"      -> { n, fixed: true, text: <какво> }
//       "БЕЛЕЖКА <n>: не е поправено: <защо>"  -> { n, fixed: false, text: <защо> }
//     any other line is not an answer; for the same n the last line wins.
//   answerStep({ notes, report, sha, attempt = 1 }) -> what the runner does after the implementer's fix round:
//       { action: 'remind', missing: number[], message }  some notes have no line and attempt < 2: the same session gets
//                                                          `message`, which names the missing numbers (К3);
//       { action: 'reply', actions }                       otherwise (report: the round's reports, joined), with
//     actions, in order, for each thread note: { kind: 'reply', threadId, body } with body
//       "Поправено в <sha, first 7>: <какво>" | "Не е поправено: <защо>" | "Без отговор от implementer-а",
//     followed by { kind: 'resolve', threadId } only for "поправено" (К1, К2, К3); and one { kind: 'comment', body } for
//     all the notes without a thread, a list "бележка → поправено/не, защо", when there are any (К9).
//   reopenActions({ threads, bot = BOT }) -> Array<{ kind: 'reopen', threadId }>  each resolved thread whose last
//     comment is not the bot's: the reviewer wrote that the fix is not right (К4).
//   tally({ threads, bot = BOT }) -> { fixed, rejected }  threads whose last bot answer is "Поправено в …" or
//     "Не е поправено: …" (К7).
//   reviewWarnings(reviewText) -> Array  the "- warning …" findings of the review text, one element per warning.
//   debtIssue({ issue, pr, warnings, projectId }) -> null | { title, description, state: 'Backlog', projectId }  (К6)
//   summaryComment({ rounds, fixed, rejected, warnings, debt }) -> the PR comment of "Какво правим" т. 5 (К7).
//   passActions({ threads, summary }) -> actions: for each unresolved thread a reply "Прието при PASS" and a resolve,
//     and last { kind: 'comment', body: summary } (К5, К7).
//   runThreadActions({ actions, graphql, comment, log }) -> Promise  runs the actions in order: reply, resolve and reopen
//     with graphql, comment with comment(body) (the PR comment as the bot). An error is logged with log(text) and the
//     next action runs; it never throws (К8).
// factory/factory.mjs uses the module; the implementer's prompts describe the answer format (Agent notes).

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// A namespace import that does not throw, so that a missing module or export fails each test that needs it.
const rt = await import('../review-threads.mjs').catch((e) => ({ __missing: e.message }));
const need = (name) => {
  assert.equal(typeof rt[name], 'function', `factory/review-threads.mjs exports ${name} (INV-102)${rt.__missing ? `: ${rt.__missing}` : ''}`);
  return rt[name];
};
const F = (name) => (...a) => need(name)(...a);
const readThreads = F('readThreads');
const reviewNotes = F('reviewNotes');
const notesBlock = F('notesBlock');
const noteAnswers = F('noteAnswers');
const answerStep = F('answerStep');
const reopenActions = F('reopenActions');
const tally = F('tally');
const reviewWarnings = F('reviewWarnings');
const debtIssue = F('debtIssue');
const summaryComment = F('summaryComment');
const passActions = F('passActions');
const runThreadActions = F('runThreadActions');

// --- the data: PR #12 of INV-76 (the task's "Защо") --------------------------------------------------------------------

const BOT = 'invoicely-agent-bot[bot]'; // К7: "Слива: invoicely-agent-bot"
const REVIEWER = 'github-actions[bot]'; // the review job's author (factory/test/review-flow.test.mjs)
const PR = 'https://github.com/invoicely-organization/invoicely/pull/12'; // INV-102 "Защо": PR #12 of INV-76
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHORT = 'a1b2c3d'; // К1: "кратък sha"
const PROJECT = '6f1d2c3b-4a59-4e8d-9c7b-1a2b3c4d5e6f';

const comment = (login, body, at) => ({ author: { login }, body, createdAt: at });
const thread = (id, file, line, comments, isResolved = false) => ({ id, isResolved, path: file, line, comments: { nodes: comments } });

const T1 = thread('PRRT_kwDOQx1Abc5Lr0a1', 'packages/db/migrations/0003_rls.sql', 44,
  [comment(REVIEWER, '**critical**: политиката за invoices не проверява company_id, фирма вижда фактурите на друга фирма.', '2026-12-01T09:10:00Z')]);
const T2 = thread('PRRT_kwDOQx1Abc5Lr0a2', 'packages/db/migrations/0004_audit.sql', 18,
  [comment(REVIEWER, '**critical**: одитът не записва кой е изтрил фактура 0000000417.', '2026-12-01T09:10:01Z')]);
const T3 = thread('PRRT_kwDOQx1Abc5Lr0a3', 'packages/db/src/roles.ts', 27,
  [comment(REVIEWER, '**critical**: ролята app може да пише в audit_log.', '2026-12-01T09:10:02Z')]);

const REVIEW_TEXT = [
  'Verdict: FAIL', '', 'Findings',
  '- critical packages/db/migrations/0003_rls.sql:44 - политиката за invoices не проверява company_id, фирма вижда фактурите на друга фирма.',
  '- critical packages/db/migrations/0004_audit.sql:18 - одитът не записва кой е изтрил фактура 0000000417.',
  '- critical packages/db/src/roles.ts:27 - ролята app може да пише в audit_log.',
].join('\n');

const REPORT_ALL = [
  'Поправих трите бележки.', '',
  'БЕЛЕЖКА 1: поправено: политиката проверява company_id = current_company()',
  'БЕЛЕЖКА 2: поправено: тригерът записва deleted_by',
  'БЕЛЕЖКА 3: не е поправено: ролята app не пише в audit_log; пише тригерът като audit_writer',
  '', 'RESULT: DONE',
].join('\n');

const kinds = (actions) => actions.map((a) => `${a.kind} ${a.threadId ?? ''}`.trim());
const replyTo = (actions, id) => actions.filter((a) => a.kind === 'reply' && a.threadId === id).map((a) => a.body);

// A GitHub replaced by a fake that keeps the threads' state and the PR comments.
function fakeGitHub(threads, { failOn = [] } = {}) {
  const state = structuredClone(threads);
  const prComments = [];
  const logs = [];
  const strings = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
  const graphql = async (query, vars = {}) => {
    const name = /unresolveReviewThread/.test(query) ? 'unresolveReviewThread'
      : /resolveReviewThread/.test(query) ? 'resolveReviewThread'
        : /addPullRequestReviewThreadReply/.test(query) ? 'addPullRequestReviewThreadReply'
          : /reviewThreads/.test(query) ? 'reviewThreads' : 'other';
    if (failOn.includes(name)) throw new Error(`gh: GraphQL: Resource not accessible by integration (${name})`);
    if (name === 'reviewThreads') return { repository: { pullRequest: { reviewThreads: { nodes: structuredClone(state), pageInfo: { hasNextPage: false, endCursor: null } } } } };
    const all = `${query}\n${JSON.stringify(vars)}`;
    const t = state.find((x) => all.includes(x.id));
    if (!t) throw new Error('GraphQL: Could not resolve to a node');
    if (name === 'resolveReviewThread') { t.isResolved = true; return { resolveReviewThread: { thread: { id: t.id, isResolved: true } } }; }
    if (name === 'unresolveReviewThread') { t.isResolved = false; return { unresolveReviewThread: { thread: { id: t.id, isResolved: false } } }; }
    if (name === 'addPullRequestReviewThreadReply') {
      const body = strings(vars).filter((s) => s !== t.id).join('\n') || query;
      t.comments.nodes.push(comment(BOT, body, '2026-12-01T10:00:00Z'));
      return { addPullRequestReviewThreadReply: { comment: { id: `PRRC_${t.comments.nodes.length}` } } };
    }
    throw new Error(`unexpected query: ${query.slice(0, 80)}`);
  };
  const commentFn = async (body) => {
    if (failOn.includes('comment')) throw new Error('gh: HTTP 403: Resource not accessible by integration');
    prComments.push(body);
  };
  return { state, prComments, logs, graphql, comment: commentFn, log: (text) => logs.push(String(text)) };
}
const byId = (gh, id) => gh.state.find((t) => t.id === id);
const botReplies = (t) => t.comments.nodes.filter((c) => c.author.login === BOT).map((c) => c.body);

// --- the answer format ------------------------------------------------------------------------------------------------

test('К1: the implementer\'s lines are read strictly: "БЕЛЕЖКА <n>: поправено: …" and "БЕЛЕЖКА <n>: не е поправено: …"', () => {
  assert.deepEqual(noteAnswers(REPORT_ALL), [ // Agent notes: the format, read strictly
    { n: 1, fixed: true, text: 'политиката проверява company_id = current_company()' },
    { n: 2, fixed: true, text: 'тригерът записва deleted_by' },
    { n: 3, fixed: false, text: 'ролята app не пише в audit_log; пише тригерът като audit_writer' },
  ]);
  assert.deepEqual(noteAnswers('БЕЛЕЖКА 2 - готово\nбележка 1 оправих я\nRESULT: DONE'), []); // Agent notes: "разчитай стриктно"
});

test('К1: the implementer gets the notes numbered, with the answer format', () => {
  const notes = reviewNotes({ threads: [T1, T2, T3], reviewText: REVIEW_TEXT });
  assert.deepEqual(notes.map((n) => [n.n, n.threadId]), [[1, T1.id], [2, T2.id], [3, T3.id]]); // К1: 3 бележки по редове
  const block = notesBlock(notes);
  for (const n of [1, 2, 3]) assert.match(block, new RegExp(`БЕЛЕЖКА ${n}\\b`)); // Agent notes: the format
  assert.match(block, /company_id/); // К1: the note's text
  assert.match(block, /поправено/); // Agent notes: the format with an example
  assert.match(block, /не е поправено/); // Agent notes
});

for (const file of ['factory/prompts/implementer.md', 'agents/implementer.md']) {
  test(`К1: ${file} describes the answer line with a Bulgarian example`, () => {
    const text = read(file);
    assert.match(text, /БЕЛЕЖКА \d+: поправено: \S/); // Agent notes: "опиши го в подканата с пример на български"
    assert.match(text, /БЕЛЕЖКА \d+: не е поправено: \S/); // Agent notes
  });
}

// --- К1, К2: the replies and resolving ----------------------------------------------------------------------------------

test('К1: after the fix round each of the three threads gets the bot\'s reply "Поправено в <sha>: …" or "Не е поправено: …"', async () => {
  const notes = reviewNotes({ threads: [T1, T2, T3], reviewText: REVIEW_TEXT });
  const step = answerStep({ notes, report: REPORT_ALL, sha: SHA });
  assert.equal(step.action, 'reply'); // К1: every note has a line
  assert.deepEqual(replyTo(step.actions, T1.id), [`Поправено в ${SHORT}: политиката проверява company_id = current_company()`]); // К1
  assert.deepEqual(replyTo(step.actions, T2.id), [`Поправено в ${SHORT}: тригерът записва deleted_by`]); // К1
  assert.deepEqual(replyTo(step.actions, T3.id), ['Не е поправено: ролята app не пише в audit_log; пише тригерът като audit_writer']); // К1

  const gh = fakeGitHub([T1, T2, T3]);
  await runThreadActions({ actions: step.actions, graphql: gh.graphql, comment: gh.comment, log: gh.log });
  for (const t of [T1, T2, T3]) assert.equal(botReplies(byId(gh, t.id)).length, 1, `${t.id} has one reply from the bot`); // К1: всяка от трите нишки
  assert.match(botReplies(byId(gh, T1.id))[0], new RegExp(`Поправено в ${SHORT}: политиката`)); // К1
  assert.match(botReplies(byId(gh, T3.id))[0], /Не е поправено: ролята app/); // К1
});

test('К2: a "поправено" thread is resolved after the reply; a "не е поправено" thread stays open', async () => {
  const notes = reviewNotes({ threads: [T1, T2, T3], reviewText: REVIEW_TEXT });
  const { actions } = answerStep({ notes, report: REPORT_ALL, sha: SHA });
  assert.deepEqual(kinds(actions).filter((k) => k.startsWith('resolve')), [`resolve ${T1.id}`, `resolve ${T2.id}`]); // К2
  assert.ok(kinds(actions).indexOf(`reply ${T1.id}`) < kinds(actions).indexOf(`resolve ${T1.id}`), 'the reply comes before resolving'); // К2
  const gh = fakeGitHub([T1, T2, T3]);
  await runThreadActions({ actions, graphql: gh.graphql, comment: gh.comment, log: gh.log });
  assert.equal(byId(gh, T1.id).isResolved, true); // К2: isResolved true
  assert.equal(byId(gh, T2.id).isResolved, true); // К2
  assert.equal(byId(gh, T3.id).isResolved, false); // К2: остава отворена
});

// --- К3: a note without a line ------------------------------------------------------------------------------------------

test('К3: a note without a line goes back to the same session with its number', () => {
  const notes = reviewNotes({ threads: [T1, T2, T3], reviewText: REVIEW_TEXT });
  const report = 'БЕЛЕЖКА 1: поправено: политиката проверява company_id\nБЕЛЕЖКА 3: не е поправено: тригерът пише в audit_log\nRESULT: DONE';
  const step = answerStep({ notes, report, sha: SHA, attempt: 1 });
  assert.equal(step.action, 'remind'); // К3: runner-ът му връща съобщение
  assert.deepEqual(step.missing, [2]); // К3: номерата на липсващите
  assert.match(step.message, /БЕЛЕЖКА 2\b|\b2\b/); // К3
  assert.doesNotMatch(step.message, /БЕЛЕЖКА [13]\b/); // К3: only the missing ones
});

test('К3: after the second attempt without a line the thread gets "Без отговор от implementer-а" and stays open', async () => {
  const notes = reviewNotes({ threads: [T1, T2, T3], reviewText: REVIEW_TEXT });
  const report = 'БЕЛЕЖКА 1: поправено: политиката проверява company_id\nБЕЛЕЖКА 3: не е поправено: тригерът пише в audit_log\n\nНе успях да довърша.';
  const step = answerStep({ notes, report, sha: SHA, attempt: 2 });
  assert.equal(step.action, 'reply'); // К3: no third attempt
  assert.deepEqual(replyTo(step.actions, T2.id), ['Без отговор от implementer-а']); // К3
  assert.ok(!kinds(step.actions).includes(`resolve ${T2.id}`)); // К3: остава отворена
  const gh = fakeGitHub([T1, T2, T3]);
  await runThreadActions({ actions: step.actions, graphql: gh.graphql, comment: gh.comment, log: gh.log });
  assert.equal(byId(gh, T2.id).isResolved, false); // К3
  assert.equal(byId(gh, T1.id).isResolved, true); // К2 still holds for the others
});

test('К3: the lines given after the reminder fill the missing ones', () => {
  const notes = reviewNotes({ threads: [T1, T2, T3], reviewText: REVIEW_TEXT });
  const report = 'БЕЛЕЖКА 1: поправено: политиката проверява company_id\nБЕЛЕЖКА 3: не е поправено: тригерът пише в audit_log\n\nБЕЛЕЖКА 2: поправено: тригерът записва deleted_by';
  const step = answerStep({ notes, report, sha: SHA, attempt: 2 });
  assert.deepEqual(replyTo(step.actions, T2.id), [`Поправено в ${SHORT}: тригерът записва deleted_by`]); // К3: "същата сесия ги допълва"
});

// --- К4: the reviewer says the fix is wrong -----------------------------------------------------------------------------

const T1_FIXED = thread(T1.id, T1.path, T1.line, [
  ...T1.comments.nodes,
  comment(BOT, `Поправено в ${SHORT}: политиката проверява company_id = current_company()`, '2026-12-01T10:00:00Z'),
], true);
const T1_WRONG = thread(T1.id, T1.path, T1.line, [
  ...T1_FIXED.comments.nodes,
  comment(REVIEWER, 'Поправката не е вярна: current_company() връща NULL за ролята app и политиката пуска всичко.', '2026-12-01T11:00:00Z'),
], true);
const T2_FIXED = thread(T2.id, T2.path, T2.line, [...T2.comments.nodes, comment(BOT, `Поправено в ${SHORT}: тригерът записва deleted_by`, '2026-12-01T10:00:01Z')], true);

test('К4: a resolved thread where the reviewer wrote after the bot\'s reply is reopened', async () => {
  assert.deepEqual(reopenActions({ threads: [T1_WRONG, T2_FIXED, T3] }), [{ kind: 'reopen', threadId: T1.id }]); // К4: only that thread
  const gh = fakeGitHub([T1_WRONG, T2_FIXED, T3]);
  await runThreadActions({ actions: reopenActions({ threads: [T1_WRONG, T2_FIXED, T3] }), graphql: gh.graphql, comment: gh.comment, log: gh.log });
  assert.equal(byId(gh, T1.id).isResolved, false); // К4: runner-ът отваря нишката пак
  assert.equal(byId(gh, T2.id).isResolved, true); // К4: the right fix stays resolved
});

test('К4: the reopened thread goes to the implementer in the next round, with the reviewer\'s comment', () => {
  const reopened = { ...T1_WRONG, isResolved: false };
  const notes = reviewNotes({ threads: [reopened, T2_FIXED], reviewText: 'Verdict: FAIL\n\nFindings\n- critical packages/db/migrations/0003_rls.sql:44 - current_company() връща NULL за ролята app.' });
  const threadNotes = notes.filter((n) => n.threadId);
  assert.deepEqual(threadNotes.map((n) => n.threadId), [T1.id]); // К4: дава я на implementer-а; a resolved thread is no note
  assert.match(threadNotes[0].text, /не е вярна/); // К4: the reviewer's comment
  assert.match(notesBlock(notes), /не е вярна/); // К4
});

// --- К5: PASS -------------------------------------------------------------------------------------------------------------

test('К5: at PASS every open thread is resolved with the reply "Прието при PASS" before the merge', async () => {
  const T3_REJECTED = thread(T3.id, T3.path, T3.line, [...T3.comments.nodes, comment(BOT, 'Не е поправено: пише тригерът като audit_writer', '2026-12-01T10:00:02Z')]);
  const T4 = thread('PRRT_kwDOQx1Abc5Lr0a4', 'packages/db/src/pool.ts', 9, [comment(REVIEWER, '**warning**: пулът няма таймаут.', '2026-12-01T11:00:00Z')]);
  const summary = 'Ревю: 2 кръга. Бележки: 2 поправени, 1 отхвърлени с причина, 2 предупреждения в INV-110. Слива: invoicely-agent-bot.';
  const actions = passActions({ threads: [T1_FIXED, T2_FIXED, T3_REJECTED, T4], summary });
  assert.deepEqual(replyTo(actions, T3.id), ['Прието при PASS']); // К5
  assert.deepEqual(replyTo(actions, T4.id), ['Прието при PASS']); // К5
  assert.deepEqual(replyTo(actions, T1.id), []); // К5: only the open ones
  const gh = fakeGitHub([T1_FIXED, T2_FIXED, T3_REJECTED, T4]);
  await runThreadActions({ actions, graphql: gh.graphql, comment: gh.comment, log: gh.log });
  assert.deepEqual(gh.state.filter((t) => !t.isResolved).map((t) => t.id), []); // К5: всички отворени нишки са затворени
  assert.equal(botReplies(byId(gh, T4.id)).at(-1), 'Прието при PASS'); // К5
});

// --- К6: the warnings become a task ---------------------------------------------------------------------------------------

const PASS_TEXT = [
  'Verdict: PASS', '', 'Findings',
  '- warning packages/db/src/pool.ts:9 - пулът към базата няма таймаут на заявка.',
  '- warning packages/db/migrations/0004_audit.sql:31 - audit_log няма индекс по company_id и created_at.',
  '- info packages/db/README.md:3 - описанието на ролите е на английски.',
].join('\n');

test('К6: two warnings at PASS make one Backlog task "Дълг от ревюто на INV-76" in the merged task\'s project', () => {
  const warnings = reviewWarnings(PASS_TEXT);
  assert.equal(warnings.length, 2); // К6: 2 предупреждения (info is not one)
  const debt = debtIssue({ issue: 'INV-76', pr: PR, warnings, projectId: PROJECT });
  assert.equal(debt.title, 'Дълг от ревюто на INV-76'); // К6: заглавие
  assert.equal(debt.state, 'Backlog'); // К6: в Backlog
  assert.equal(debt.projectId, PROJECT); // К6: в проекта на слятата задача
  assert.ok(debt.description.includes(PR), 'links the PR'); // К6: линк към PR-а
});

test('К6: the debt task has the template\'s sections, passes sessionGate and has each warning as a criterion', () => {
  const debt = debtIssue({ issue: 'INV-76', pr: PR, warnings: reviewWarnings(PASS_TEXT), projectId: PROJECT });
  for (const s of ['Защо', 'Какво правим', 'Извън обхвата', 'Критерии за приемане', 'Готово е, когато']) {
    assert.match(debt.description, new RegExp(`^## ${s}\\s*$`, 'm'), `section ${s}`); // К6: разделите на образеца (INV-82)
  }
  assert.deepEqual(sessionGate({ text: `# INV-111: ${debt.title}\n\n${debt.description}` }), { action: 'run' }); // К6: минава sessionGate
  const criteria = debt.description.split('\n').filter((l) => /\*\*К\d+\.\*\*/.test(l));
  assert.equal(criteria.length, 2); // К6: всяко предупреждение е критерий
  assert.match(criteria[0], /\*\*К1\.\*\* Когато .+, тогава .+/); // К6: "**К1.** Когато …, тогава …"
  assert.match(criteria[1], /\*\*К2\.\*\* Когато .+, тогава .+/); // К6
  assert.match(criteria.join('\n'), /таймаут/); // К6: the first warning
  assert.match(criteria.join('\n'), /индекс по company_id/); // К6: the second warning
});

test('К6: without warnings no task is created', () => {
  const warnings = reviewWarnings('Verdict: PASS\n\nFindings\n- info packages/db/README.md:3 - описанието е на английски.');
  assert.equal(warnings.length, 0); // К6
  assert.equal(debtIssue({ issue: 'INV-76', pr: PR, warnings, projectId: PROJECT }), null); // К6: задача не се създава
});

// --- К7: the summary is the bot's last comment ----------------------------------------------------------------------------

test('К7: the summary reads "Ревю: N кръга. Бележки: X поправени, Y отхвърлени с причина, Z дребни (nit) в <INV-yy>. Слива: invoicely-agent-bot."', () => {
  assert.equal(summaryComment({ rounds: 3, fixed: 9, rejected: 2, warnings: 2, debt: 'INV-110' }),
    'Ревю: 3 кръга. Бележки: 9 поправени, 2 отхвърлени с причина, 2 дребни (nit) в INV-110. Слива: invoicely-agent-bot.');
  assert.equal(summaryComment({ rounds: 1, fixed: 0, rejected: 0, warnings: 3, score: 0.85 }),
    'Ревю: оценка 0,85, 1 кръга. Бележки: 0 поправени, 0 отхвърлени с причина, 3 дребни (nit). Слива: invoicely-agent-bot.'); // К7, "Какво правим" т. 5
});

test('К7: the numbers come from the threads, and the summary is the last comment the bot writes before the merge', async () => {
  const T3_REJECTED = thread(T3.id, T3.path, T3.line, [...T3.comments.nodes, comment(BOT, 'Не е поправено: пише тригерът като audit_writer', '2026-12-01T10:00:02Z')]);
  const T1_REFIXED = thread(T1.id, T1.path, T1.line, [...T1_WRONG.comments.nodes, comment(BOT, 'Поправено в 9f8e7d6: current_company() не връща NULL', '2026-12-01T12:00:00Z')], true);
  const threads = [T1_REFIXED, T2_FIXED, T3_REJECTED];
  assert.deepEqual(tally({ threads }), { fixed: 2, rejected: 1 }); // К7: верните числа (T1 counted once though answered twice)
  const summary = summaryComment({ rounds: 2, fixed: 2, rejected: 1, warnings: 2, debt: 'INV-110' });
  const actions = passActions({ threads, summary });
  assert.deepEqual(actions.at(-1), { kind: 'comment', body: summary }); // К7: последният коментар
  const gh = fakeGitHub(threads);
  await runThreadActions({ actions, graphql: gh.graphql, comment: gh.comment, log: gh.log });
  assert.equal(gh.prComments.at(-1), summary); // К7
});

// --- К8: GitHub refuses -----------------------------------------------------------------------------------------------------

test('К8: a refused reply or resolve is logged and the next actions still run', async () => {
  const notes = reviewNotes({ threads: [T1, T2, T3], reviewText: REVIEW_TEXT });
  const { actions } = answerStep({ notes, report: REPORT_ALL, sha: SHA });
  const gh = fakeGitHub([T1, T2, T3], { failOn: ['resolveReviewThread'] });
  await runThreadActions({ actions, graphql: gh.graphql, comment: gh.comment, log: gh.log }); // К8: does not throw
  assert.ok(gh.logs.length >= 2, 'each refused resolve is logged'); // К8: записва го в лога
  assert.match(gh.logs.join('\n'), /Resource not accessible by integration/); // К8: the API error
  for (const t of [T1, T2, T3]) assert.equal(botReplies(byId(gh, t.id)).length, 1); // К8: продължава
});

test('К8: when every GitHub call fails at PASS, nothing throws, so the merge goes on', async () => {
  const actions = passActions({ threads: [T3], summary: 'Ревю: 1 кръга. Бележки: 0 поправени, 0 отхвърлени с причина, 0 предупреждения. Слива: invoicely-agent-bot.' });
  const gh = fakeGitHub([T3], { failOn: ['addPullRequestReviewThreadReply', 'resolveReviewThread', 'comment'] });
  await runThreadActions({ actions, graphql: gh.graphql, comment: gh.comment, log: gh.log }); // К8: сливането не се спира
  assert.ok(gh.logs.length >= 3, 'reply, resolve and the comment are logged'); // К8
});

test('К8: threads that cannot be read are logged and give no threads', async () => {
  const gh = fakeGitHub([T1], { failOn: ['reviewThreads'] });
  assert.deepEqual(await readThreads({ graphql: gh.graphql, owner: 'invoicely-organization', repo: 'invoicely', number: 12, log: gh.log }), []); // К8
  assert.match(gh.logs.join('\n'), /Resource not accessible/); // К8
  const ok = fakeGitHub([T1, T2]);
  const threads = await readThreads({ graphql: ok.graphql, owner: 'invoicely-organization', repo: 'invoicely', number: 12, log: ok.log });
  assert.deepEqual(threads.map((t) => [t.id, t.isResolved]), [[T1.id, false], [T2.id, false]]); // Agent notes: reviewThreads (id, isResolved)
});

// --- К9: notes in the review's text ---------------------------------------------------------------------------------------

test('К9: notes without a thread are answered in one bot comment after the round, a list "бележка → поправено/не, защо"', async () => {
  const text = [
    REVIEW_TEXT,
    '- critical packages/db/src/seed.ts:5 - seed-ът създава фирма "Техномаркет България" ЕАД с ЕИК 12345, а ЕИК е 9 цифри.',
    '- warning packages/db/package.json:12 - скриптът migrate не спира при грешка.',
  ].join('\n');
  const notes = reviewNotes({ threads: [T1, T2, T3], reviewText: text });
  assert.deepEqual(notes.map((n) => [n.n, n.threadId]), [[1, T1.id], [2, T2.id], [3, T3.id], [4, null], [5, null]]); // К9: no thread
  const report = `${REPORT_ALL}\nБЕЛЕЖКА 4: поправено: ЕИК 175074752\nБЕЛЕЖКА 5: не е поправено: migrate е в INV-80`;
  const { actions } = answerStep({ notes, report, sha: SHA });
  const comments = actions.filter((a) => a.kind === 'comment');
  assert.equal(comments.length, 1); // К9: един общ коментар
  assert.match(comments[0].body, /ЕИК 12345|seed/); // К9: бележка
  assert.match(comments[0].body, /ЕИК 175074752/); // К9: поправено, какво
  assert.match(comments[0].body, /migrate е в INV-80/); // К9: не, защо
  assert.ok(actions.filter((a) => a.kind === 'reply').every((a) => a.threadId), 'notes without a thread get no thread reply'); // К9
  const gh = fakeGitHub([T1, T2, T3]);
  await runThreadActions({ actions, graphql: gh.graphql, comment: gh.comment, log: gh.log });
  assert.equal(gh.prComments.length, 1); // К9: след кръга
});

test('К9: a round with only thread notes writes no general comment', () => {
  const { actions } = answerStep({ notes: reviewNotes({ threads: [T1, T2, T3], reviewText: REVIEW_TEXT }), report: REPORT_ALL, sha: SHA });
  assert.equal(actions.filter((a) => a.kind === 'comment').length, 0); // К9
});

// --- К10 and the wiring ---------------------------------------------------------------------------------------------------

test('К10: CI runs every factory test, this file included', () => {
  assert.match(read('.github/workflows/ci.yml'), /node --test factory\/test\/\*\.test\.mjs/); // К10: the command
  assert.ok(fs.existsSync(path.join(ROOT, 'factory/test/review-threads.test.mjs'))); // К10: the new tests are in the glob
});

test('К10: factory.mjs uses factory/review-threads.mjs for the fix round and the merge', () => {
  const src = read('factory/factory.mjs');
  assert.match(src, /from '\.\/review-threads\.mjs'/); // Agent notes: the new logic in its own file
  for (const name of ['answerStep', 'passActions', 'runThreadActions', 'debtIssue', 'summaryComment', 'reopenActions']) {
    assert.ok(src.includes(name), `factory.mjs uses ${name}`); // К1–К9: the runner does it
  }
});
