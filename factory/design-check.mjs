// The design check of a frontend task (Yoan, 01.12.2026: "100% сме сигурни, че се следва дизайна, прототипите ... и
// потоците на потребителите"), as pure decisions. The reviewer in CI cannot see the prototype (the repos are public,
// the knowledge folder is not), so before the PR is pushed a local session of the role design-reviewer compares the
// screen that was built with the prototype's pictures, the flow sketches and the theme. Its findings go back to the
// implementer in "design rounds", which are not the review's fix rounds; what stays open after them is written into
// the PR description for the reviewer in CI and for Yoan. Nothing here waits for Yoan.
import path from 'node:path';
import { findingLevel, scoredVerdict, scoreText, verdictOf } from './review-score.mjs';

export const DESIGN_ROLE = 'design-reviewer';
// The session only reads: the task's copy and the knowledge folder.
export const DESIGN_TOOLS = Object.freeze(['Read', 'Grep', 'Glob']);
// API dollars one check may spend; a check that runs out is skipped, the task goes on.
export const DESIGN_BUDGET_USD = 3;
// Times the findings go back to the implementer in a task; after them the PR is opened with what is still open.
export const MAX_DESIGN_ROUNDS = 2;
// Where the screens live in the product repo, and the file that names the prototype's pictures in the knowledge folder.
const WEB = 'apps/web/';
export const PROTOTYPE_INDEX = path.join('prototype', 'screens', 'INDEX.md');

// The files of the web app among `files`.
export const webFiles = (files) => (files ?? []).filter((file) => file.startsWith(WEB));
// The one line the runner writes when the check is skipped because there is nothing to compare with.
export const PROTOTYPE_MISSING = `the knowledge folder or its ${PROTOTYPE_INDEX} is missing; the design check is skipped`;

// Whether the check runs after an implementer's step: only for a task with the label frontend, only when the
// prototype's pictures are there to compare with, and only when there is something new to look at: files of the web
// app changed since the last check (`files`), or the step was a design round (`afterDesignRound`). A design round is
// always checked again, also when it changed no file: the implementer may have left the code and named a criterion
// of the task, and only the design-reviewer can drop its own finding for that.
export function designCheckStep({ role, files = [], hasPrototype, afterDesignRound = false }) {
  if (role !== 'frontend' || !(afterDesignRound || webFiles(files).length)) return { action: 'publish' };
  if (!hasPrototype) return { action: 'publish', log: PROTOTYPE_MISSING };
  return { action: 'check' };
}

// The prototype pictures the check compared with, from its line "Screens: A0-x.png, A0-x--state.png" ("Screens: none
// - <why>" gives none).
export function designScreens(text) {
  const line = /^\s*\**Screens:?\**\s*:?\s*(.*)$/im.exec(text ?? '')?.[1] ?? '';
  return [...new Set(line.match(/[\w./-]+\.png/g) ?? [])];
}

// The check's answer, read with the review's own parser and score: the verdict (PASS or FAIL), the score, the finding
// lines and the pictures. null when the text is not an answer (no verdict line and no finding). `rounds`: the design
// rounds the task already had; here, unlike the review of CI, nits alone send the work back once.
export function designResult(text, { rounds = 0 } = {}) {
  const body = String(text ?? '');
  const said = verdictOf(body);
  const findings = body.split('\n').map((line) => line.trim()).filter((line) => findingLevel(line) !== null);
  if (!said && !findings.length) return null;
  // The check has no QUESTION: nobody answers here, so such an answer is judged by its findings alone.
  const { verdict, score, counts } = scoredVerdict({ reviewerVerdict: said === 'FAIL' ? 'FAIL' : 'PASS', text: body, nitsSentBack: rounds > 0 });
  return { verdict, score, counts, findings, screens: designScreens(body) };
}

// What the runner does with the answer. `note` is what the PR description will say about the design:
//   status 'pass'    the check passed (the findings left are accepted nits and suggestions)
//   status 'open'    it did not pass; `findings` are open (kept also while a design round runs, so that a round that
//                    changes nothing still leaves them written)
//   status 'unread'  the session gave no answer the runner could read; the task goes on unchecked
export function designStep({ result, rounds = 0, review = '' }) {
  if (!result) return { action: 'publish', note: { status: 'unread' } };
  const { score, screens, findings } = result;
  if (result.verdict === 'PASS') return { action: 'publish', note: { status: 'pass', score, screens, findings, rounds } };
  const note = { status: 'open', score, screens, findings, rounds };
  if (rounds >= MAX_DESIGN_ROUNDS) return { action: 'publish', note };
  const round = rounds + 1;
  return { action: 'fix', round, note: { ...note, rounds: round }, message: designFixMessage({ round, review }) };
}

// What the implementer gets in a design round.
export function designFixMessage({ round, maxRounds = MAX_DESIGN_ROUNDS, review }) {
  return [
    `Design round ${round} of ${maxRounds} on your work, before the reviewer in CI sees it.`,
    `The design-reviewer compared the screen you built with the approved prototype (the pictures in prototype/screens of the knowledge folder), the flow sketches and the app's theme, and did not pass it. Its review:\n\n${review}`,
    'Open the pictures and files its Evidence names (Read shows a PNG as a picture) and fix every critical finding and every nit marked nit-now; a plain nit you fix when it is quick, a suggestion is yours to take or leave. Colours, sizes and spacing come only from the theme tokens and the components in shared/ui and shared/components: never copy a literal value from the prototype. Where a finding contradicts the task\'s criteria, the task wins: leave the code and name the criterion in your summary. Never build something only the prototype has and the task does not ask for.',
    'Same rules as before: do not change the tests. If a test fixes a wording or an order that the task does not ask for and the prototype contradicts, end with RESULT: TEST_WRONG and the reason. This round does not wait for Yoan: decide from the task, its documents and the knowledge folder.',
    'Do not commit or push: the runner does that. End with what you changed (in Bulgarian, at most 5 lines) and RESULT: DONE.',
  ].join('\n\n');
}

// What a later check of the same task is told: the earlier review and the implementer's answer to it.
export function designRecheckMessage({ review, report }) {
  return [
    'This is a later check of the same task. Your earlier review of it:',
    review || '(not kept)',
    'The implementer\'s answer after it:',
    report || '(no report)',
    'Check each earlier finding against the code as it is now: say nothing about one that is fixed; do not write one again in new words; where the implementer names a criterion of the task for leaving the code, judge the reason, and when it holds drop the finding. Then look at what changed since.',
  ].join('\n\n');
}

const MARK = { open: '<!-- design-check -->', close: '<!-- /design-check -->' };
export const DESIGN_OPEN_HEADING = '## Дизайн: отворени бележки';

const screensText = (screens = []) => (screens.length
  ? `${screens.length} ${screens.length === 1 ? 'екран' : 'екрана'}: ${screens.join(', ')}`
  : 'прототипът няма такъв екран; сверени са токените, общите компоненти, състоянията и правилата от скиците');

// The design check's part of the PR description, between two markers so that a later check replaces it: one line when
// it passed, the open findings under their heading when it did not.
export function designSection(note) {
  if (!note) return '';
  const lines = [];
  if (note.status === 'unread') lines.push('Дизайн: проверката по прототипа не даде четим резултат; екранът не е сверен.');
  else if (note.status === 'pass') {
    lines.push(`Дизайн: сверено с прототипа (${screensText(note.screens)}), оценка ${scoreText(note.score)}`);
    if (note.findings?.length) lines.push('', '<details>', `<summary>Дизайн: приети дребни бележки (${note.findings.length})</summary>`, '', ...note.findings, '', '</details>');
  } else {
    lines.push(
      DESIGN_OPEN_HEADING, '',
      `Проверката по прототипа преди ревюто (${screensText(note.screens)}) не мина: оценка ${scoreText(note.score)} след ${note.rounds ?? 0} от ${MAX_DESIGN_ROUNDS} дизайн кръга. Отворени са:`, '',
      ...(note.findings?.length ? note.findings : ['- critical [design] проверката писа FAIL без бележка, която runner-ът може да прочете.']),
    );
  }
  return [MARK.open, ...lines, MARK.close].join('\n');
}

// The PR description with the design part: in place of the earlier one, else before the last line "Linear: INV-x",
// else at the end. null when nothing changes, so that the description is not edited.
export function withDesignSection(body, section) {
  const text = String(body ?? '');
  if (!section) return null;
  const start = text.indexOf(MARK.open);
  const end = text.indexOf(MARK.close, start + 1);
  let next;
  if (start !== -1 && end !== -1) next = `${text.slice(0, start)}${section}${text.slice(end + MARK.close.length)}`;
  else {
    const tail = /\nLinear: \S+\s*$/.exec(text);
    next = tail ? `${text.slice(0, tail.index).trimEnd()}\n\n${section}\n${tail[0]}` : `${text.trimEnd()}\n\n${section}\n`;
  }
  return next === text ? null : next;
}
