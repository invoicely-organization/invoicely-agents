#!/usr/bin/env node
// The runner: from a task in Linear to a merged PR with a review and a summary (INV-64, the document "Процесът").
//
//   1. A task Yoan moves to Ready goes into the queue, unless a task that blocks it is still open.
//   2. test-author writes the tests in its own session; the runner commits them. Then the implementer, in another
//      session, writes the code until they pass; the runner commits, pushes and opens the PR to main. The role guard
//      locks the tests for the implementer and the code for test-author, and the runner checks every session's diff.
//      A test the implementer calls wrong goes back to test-author with the reason.
//      A task labelled frontend is compared with the approved prototype before the push, by a read-only session of
//      the role design-reviewer; what differs goes back to the implementer, at most 2 design rounds (design-check.mjs).
//   3. The reviewer reads the PR in CI (the review job) and writes a GitHub review, inline where it can.
//   4. Findings or a red CI: the implementer fixes them in the same PR and the reviewer looks again, up to 5 rounds;
//      then the task goes to "Чака Йоан" as a БЛОК. An exhausted Max limit is not a failure: the step waits and runs
//      again after the reset.
//   5. Reviewer PASS and green CI: the runner writes the agents' whole report in the PR and merges.
//   6. A short summary with the PR link goes into the task, which goes to Done; a UI task gets the label
//      "Сутрешна проверка" for Yoan's check.
//   7. After a merge into invoicely, the @smoke E2E scenarios run against staging in the background once it runs the
//      merge commit; red becomes an Urgent fix task in Ready (smoke.mjs, INV-99).
//
// The runner does not wait for Yoan (INV-96): an agent's question goes back to the same session with the sources
// (documents.mjs SOURCE_DOCUMENTS); only a "БЛОК:" line, more than 5 fix rounds, 3 times the budget or a review stuck
// twice stop a task. In Linear the runner writes at most 5 lines and 800 characters; everything else is in the PR.
//
//   factory queue run              the runner (launchd runs it as com.invoicely.runner)
//   factory status                 the sessions in progress, the queue, locks and the last runs
//
// Up to maxSessions steps (config.json, 5 by default) run at once, each on a different task in its own copy (INV-97).
//   factory pause [--wait] | resume
//   factory requeue <INV-xx> [--message <text>]   put back a task that waits for Yoan, without his answer in Linear
//   factory clean [--dry-run]      copies and branches of finished tasks
//   factory linear ask|comment <INV-xx> --body-file <file> | factory linear state <INV-xx> <state>
//   factory service install|uninstall|status
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { conflictDetails, conflictOwners, conflictSides, mainAhead, mergeInProgress, mergeOriginMain, openConflicts, policyViolations, settleConflicts, unmergedFiles } from './git-check.mjs';
import { appSettings, installationToken, sessionEnv, writeGhConfig } from './github-app.mjs';
import { documentsBlock, linearDocument, linearGlossary, prDocumentsSection, selfDecideMessage, sessionGate, SOURCE_DOCUMENTS, taskDocuments } from './documents.mjs';
import { cleanupSummary, oldLogs, parseWorktrees, planCleanup } from './janitor.mjs';
import { linearClient, mention } from './linear.mjs';
import { allPages, answerAfter, planFromReady } from './linear-sync.mjs';
import { boundsFindings, outOfBounds, prRoleSection, roleGate, rolePrompt } from './role-rules.mjs';
import {
  ANSWER_POLL_MS, answerFirst, blockBody, budgetAnswer, budgetStep, conflictStep, conflictTurn, deletedConflictNote, freshConflictMessage, guardMessage, interruptedItem, RESTART_WAIT_MS, restartStep, classify, entryCosts, fillTemplate, findingLines, isReviewCheck, LINEAR_COMMENT_LIMIT, limitWaitEntry, linearText,
  MAX_CONFLICT_TRIES, maxSessionsOf, mergedStep, minutesBetween, newQueueEntry, parseOutcome, parseResult, prReportBody, questionStep, redCiStep, replaceDoneSection, retryAt, reviewDecision,
  reviewQuestionStep, reviewStuckStep, reviewText, roundStep, runnableBatch, servicePlist, sessionArgs, sessionFiles, sessionModel, sessionsLine, statusAction,
  statusLines, stoppedTaskPlan, summaryBody, taskCost, testConflictStep, transcriptFile, unreadableResult, wantsDebtTask,
} from './lib.mjs';
import { ciLog } from './ci-log.mjs';
import {
  ANSWER_ATTEMPTS, answerStep, BOT, debtIssue, noteAnswers, notesBlock, passActions, readThreads, reopenActions, reviewNotes, reviewWarnings, runThreadActions,
  summaryComment, tally,
} from './review-threads.mjs';
import { emptyTrash, removeCopy } from './copies.mjs';
import { knowledgeSection, knowledgeSyncDue, syncKnowledge } from './knowledge.mjs';
import { DESIGN_BUDGET_USD, DESIGN_ROLE, DESIGN_TOOLS, designCheckStep, designRecheckMessage, designResult, designSection, designStep, PROTOTYPE_INDEX, PROTOTYPE_MISSING, webFiles, withDesignSection } from './design-check.mjs';
import { runProcess } from './session-process.mjs';
import { createSmokeTrigger } from './smoke.mjs';
import { appendLedger, readQueue as readQueueFile, updateItem as updateQueueItem, writeQueue as writeQueueFile } from './store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const STATE = process.env.INVOICELY_HOME || path.join(HOME, '.invoicely');
const AGENTS_REPO = path.join(HOME, 'projects', 'invoicely-agents');
const config = {
  // The repos the agents work in; a task's Linear label picks one (see linear-sync.mjs).
  repos: { invoicely: path.join(HOME, 'projects', 'invoicely'), 'invoicely-agents': AGENTS_REPO },
  // The plugin loads from its own copy, outside the repo: Claude Code refuses edits to every file under a loaded
  // plugin's folder, and the task copies live inside the repo (INV-49).
  plugin: path.join(STATE, 'plugin'),
  pluginRef: 'origin/main',
  budgetUsd: 15, // API dollars a task's sessions may spend; the runner raises it up to 3 times this, then asks Yoan
  nodeBin: '',
  linearTeam: 'INV',
  // Everything the project knows, for the agents to read (knowledge.mjs); a folder that does not exist is not used.
  knowledgeDir: path.join(HOME, 'projects', 'invoicely-knowledge'),
  ...readJson(path.join(STATE, 'config.json'), {}),
};
// The sandbox of the agent sessions (INV-57): their Bash commands may not read the runner's state, SSH, gh, AWS,
// Docker or git credentials or the Keychain, and reach only GitHub and npm.
const SANDBOX = path.join(HERE, 'sandbox.json');
const QUEUE = path.join(STATE, 'queue.json');
const LEDGER = path.join(STATE, 'ledger', 'runs.jsonl');
const PAUSED = path.join(STATE, 'paused');
const TRASH = path.join(STATE, 'trash'); // removed working copies on their way to deletion (copies.mjs)
for (const dir of ['locks', 'ledger', 'logs', 'briefs']) fs.mkdirSync(path.join(STATE, dir), { recursive: true });

const MAX_DISPUTES = 2; // times a test goes back to test-author before its decision is final, without Yoan (INV-96 К6)
const MAX_LIMIT_WAITS = 8; // limit resets waited for in a row before Yoan is told ("Credit balance is too low" may not reset)
const MAX_REVIEW_ERRORS = 5; // rounds in a row in which GitHub or git failed on a PR before Yoan is told
const REVIEW_TIMEOUT_MINUTES = 150;
const PR_BODY_LIMIT = 65000; // GitHub refuses a PR description of more than about 65 536 characters
// The collapsed "Документи" section openPr writes with prDocumentsSection.
const PR_DOCUMENTS_SECTION = /<details>\n<summary>Документи \(\d+\)<\/summary>[\s\S]*?\n<\/details>/;

// The runner runs from the main checkout of invoicely-agents, which stays on main and which nobody works in.
const RUNS_FROM_REPO = path.resolve(path.dirname(HERE)) === path.resolve(AGENTS_REPO);
let startCommit = null;
try {
  startCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.dirname(HERE), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
} catch {
  // not a git checkout: no self-update
}

// What the sessions may run. They do not commit, merge, push or open PRs: the runner does, as the bot.
// WebFetch and WebSearch: read-only internet for test-author and implementer (INV-185, Yoan 01.12.2026). They do not go
// through the Bash sandbox network, so factory/sandbox.json keeps GitHub and npm only. The reviewer in CI has neither.
const COMMON_TOOLS = [
  'Agent', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch',
  'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(ls:*)', 'Bash(mkdir:*)',
];
const REPO_TOOLS = {
  // The * form: on 25.11 `Bash(node scripts/:*)` refused `node scripts/x.mjs`, `Bash(node scripts/*)` allowed it.
  'invoicely-agents': ['Bash(node --test:*)', 'Bash(node --check:*)', 'Bash(claude plugin validate:*)', 'Bash(node scripts/*)', 'Bash(node hooks/*)'],
  invoicely: ['Bash(pnpm:*)', 'Bash(node --test:*)', 'Bash(npx tsc:*)', 'Bash(npx vitest:*)', 'Bash(npx eslint:*)', 'Bash(npx playwright:*)'],
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function log(message) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

// The same line every round says nothing new: a state is logged once.
const loggedOnce = new Set();
function logOnce(key, message) {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  log(message);
}

function git(cwd, args, env) {
  return execFileSync('git', args, { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).toString().trim();
}

const gitZ = (cwd, args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).toString().split('\0').filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- The queue and the ledger ---

// Several steps run at once (INV-97): store.mjs writes the queue and the ledger without losing a change.
function readQueue() {
  return readQueueFile(QUEUE);
}

function writeQueue(queue) {
  writeQueueFile(QUEUE, queue);
}

// Change one queue item by its task id; null removes it. The file is re-read, so edits made meanwhile stay.
function updateItem(issue, change) {
  updateQueueItem(QUEUE, issue, change);
}

function ledger(entry) {
  appendLedger(LEDGER, { ended: new Date().toISOString(), ...entry });
}

function readLedger() {
  if (!fs.existsSync(LEDGER)) return [];
  return fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

// --- Copies, the plugin and GitHub ---

// The plugin loads from its own copy at origin/main: a PR cannot change the agents that work on it.
function ensureRuntime() {
  const runtime = config.plugin;
  if (!fs.existsSync(runtime)) {
    git(AGENTS_REPO, ['fetch', '-q', 'origin']);
    git(AGENTS_REPO, ['worktree', 'add', '-q', '--detach', runtime, config.pluginRef]);
  } else {
    git(runtime, ['fetch', '-q', 'origin']);
    git(runtime, ['checkout', '-q', '--detach', config.pluginRef]);
  }
  return runtime;
}

const repoDir = (task) => config.repos[task.repo] ?? config.repos.invoicely;
// The task's copy is one of Claude Code's own worktrees in the repo, .claude/worktrees/<branch> (in .gitignore). It
// lives as long as the task: the runner removes it after the merge.
const copyPath = (task) => path.join(repoDir(task), '.claude', 'worktrees', task.branch);

function ensureWorktree(task) {
  const wt = copyPath(task);
  if (fs.existsSync(wt)) return wt;
  const repo = repoDir(task);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, ['fetch', '-q', 'origin']);
  try {
    git(repo, ['worktree', 'add', '-q', wt, task.branch]);
  } catch {
    git(repo, ['worktree', 'add', '-q', '-b', task.branch, wt, 'origin/main']);
  }
  return wt;
}

function repoSlug(repo) {
  return /github\.com[:/](.+?)(?:\.git)?$/.exec(git(repo, ['remote', 'get-url', 'origin']))?.[1];
}

// The bot's environment for the runner's own git and gh: commits, pushes, PRs and merges go out as the GitHub App.
async function botEnv() {
  const app = appSettings(STATE);
  if (!app) return { ...process.env };
  const ghConfigDir = path.join(STATE, 'gh-bot');
  writeGhConfig(ghConfigDir, await installationToken(app), app.slug);
  return sessionEnv({ ...process.env }, {
    slug: app.slug, botUserId: app.botUserId, ghConfigDir,
    helperCommand: `!'${process.execPath}' '${path.join(HERE, 'github-app.mjs')}' git-credential`,
  });
}

// gh for the runner; asBot as the GitHub App, otherwise as Yoan (reads, and reruns the App may not do).
async function gh(args, { asBot = false, json = false, cwd = AGENTS_REPO } = {}) {
  const env = asBot ? await botEnv() : { ...process.env };
  let out;
  try {
    out = execFileSync('gh', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).toString();
  } catch (error) {
    // gh pr checks exits with 8 while checks run and 1 when one failed, and still prints the JSON.
    out = error.stdout?.toString() ?? '';
    if (!json || !out.trim()) throw new Error(`gh ${args.join(' ')}: ${(error.stderr?.toString() || error.message).trim().slice(0, 300)}`);
  }
  return json ? JSON.parse(out) : out.trim();
}

// --- The role guard after every session ---

// The policy comes from the plugin's copy at origin/main, not from the task's branch.
const guardPolicy = () => path.join(ensureRuntime(), 'policies', 'role-guard.yaml');

function guardViolations(wt, before, role) {
  return policyViolations(wt, before, role, guardPolicy());
}

// The runner's own git never runs hooks: nothing a session wrote may run with the bot's token.
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

// Commits everything in the copy as the bot; finishes a merge of main when one is in progress. Returns true when
// there was something to commit. The caller checks for unresolved conflicts first.
async function commitAll(wt, message) {
  const env = await botEnv();
  git(wt, ['add', '-A'], env);
  const merging = mergeInProgress(wt);
  if (!merging && git(wt, ['diff', '--cached', '--name-only']) === '') return false;
  git(wt, [...NO_HOOKS, 'commit', '-q', ...(merging ? ['--no-edit'] : ['-m', message])], env);
  return true;
}

async function push(task, wt) {
  git(wt, [...NO_HOOKS, 'push', '-q', '-u', 'origin', `HEAD:refs/heads/${task.branch}`], await botEnv());
  return git(wt, ['rev-parse', 'HEAD']);
}

// --- Sessions ---

const CONTINUE = 'You were interrupted (the usage limit, a restart or the Mac turned off). Continue exactly where you stopped and finish the same instructions, ending with the RESULT line.';

// The tasks whose step runs now, with what their lock file says (pid, since, and the role and startedAt of the
// session once it runs): lock files of a process that is gone (a power cut) do not count.
function activeLockInfos() {
  return fs.readdirSync(path.join(STATE, 'locks')).map((file) => ({ ...readJson(path.join(STATE, 'locks', file), {}), issue: file.replace(/\.lock$/, '') })).filter((info) => {
    const pid = Number(info.pid);
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === 'EPERM';
    }
  });
}

function activeLocks() {
  return activeLockInfos().map((info) => info.issue);
}

// The session in a task's lock file, for `factory status` (К5).
function markLock(issue, fields) {
  const file = path.join(STATE, 'locks', `${issue}.lock`);
  const held = readJson(file, null);
  if (held?.pid === process.pid) fs.writeFileSync(file, JSON.stringify({ ...held, ...fields }));
}

function lock(issue) {
  const file = path.join(STATE, 'locks', `${issue}.lock`);
  const pid = Number(readJson(file, {}).pid);
  if (pid) {
    try {
      process.kill(pid, 0);
      throw new Error(`${issue} is already running (pid ${pid})`);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
  return () => fs.rmSync(file, { force: true });
}

// Where Claude Code's own installer puts claude (~/.local/bin, since 25.11 on this Mac), before the service's PATH.
const SESSION_PATH = (base) => [config.nodeBin, path.join(HOME, '.local', 'bin'), base].filter(Boolean).join(':');

// The claude processes that run now and the copy each runs in, so that a restart for new code can stop them (INV-186 К5).
const sessionChildren = new Map();

// stdout goes to resultFile and stderr to logFile, as files the child writes itself, not through a pipe (INV-195).
async function runClaude(args, cwd, { resultFile, logFile }, role, onStart = () => {}) {
  const env = { ...process.env };
  env.PATH = SESSION_PATH(env.PATH);
  // The session works without any GitHub identity: the runner pushes and opens the PR.
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[key];
  // The role guard reads the role from here, for the whole session and its subagents.
  env.INVOICELY_ROLE = role;
  // A headless session ends with its last turn: an agent left running in the background would be lost with it.
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
  // Marks the agent's session: the runner's own CLI refuses to run inside it (see main).
  env.INVOICELY_AGENT_SESSION = '1';
  // claude not found or not startable: runProcess resolves with spawnError, the step failed to start and the runner
  // itself goes on (25.11: ENOENT under launchd crashed the runner every minute).
  let child = null;
  try {
    return await runProcess({
      command: 'claude', args, cwd, env, resultFile, logFile,
      onStart: (started) => { child = started; sessionChildren.set(child, cwd); onStart(); },
    });
  } finally {
    if (child) sessionChildren.delete(child);
  }
}

// The model in the agent file's front matter (agents/<role>.md in the plugin's copy), for the ledger.
function agentModel(runtime, role) {
  try {
    return /^model:\s*(\S+)/m.exec(fs.readFileSync(path.join(runtime, 'agents', `${role}.md`), 'utf8'))?.[1] ?? 'agent default';
  } catch {
    return 'agent default';
  }
}

// A session can be resumed only when Claude Code kept its transcript; one that never started cannot.
function sessionExists(cwd, id) {
  return fs.existsSync(transcriptFile(HOME, cwd, id));
}

function testsLine(task) {
  if (!task.testsCommit) return 'test-author wrote no tests for this task; its report says why.';
  return `in commit ${task.testsCommit.slice(0, 10)}: ${(task.testFiles ?? []).join(', ') || 'see git show --stat'}`;
}

// The documents the agents got, kept next to the brief for the PR description.
const documentsFile = (task) => path.join(STATE, 'briefs', `${task.issue}.documents.json`);

// The task's Linear documents (INV-71): the linked ones, and the glossary for the invoicely repo.
async function readTaskDocuments(task, text) {
  return taskDocuments({
    text, repo: task.repo,
    getDocument: (slugId) => linearDocument(linear, slugId),
    findGlossary: () => linearGlossary(linear).catch((error) => {
      log(`${task.issue}: the glossary could not be read: ${error.message.slice(0, 200)}`);
      return null;
    }),
  });
}

// The knowledge folder when it is there (config.knowledgeDir); null when it is not, and then nothing changes.
function knowledgeDir() {
  return config.knowledgeDir && fs.existsSync(config.knowledgeDir) ? config.knowledgeDir : null;
}

// The Linear documents in the knowledge folder are refreshed once an hour; a Linear that does not answer leaves the
// last copy in place and is tried again on the next round.
let knowledgeSyncedAt = 0;
async function maybeSyncKnowledge(force = false) {
  const dir = knowledgeDir();
  if (!dir || (!force && !knowledgeSyncDue({ lastMs: knowledgeSyncedAt, now: Date.now() }))) return null;
  const count = await syncKnowledge({ linear, dir });
  knowledgeSyncedAt = Date.now();
  log(`knowledge: ${count} Linear documents written to ${dir}`);
  return count;
}

// One session of a role on the task's copy: a new one with the role's prompt, or the same session resumed with a
// message. Returns what the session left: its status, its report and what it cost.
// `opts` are for a session that is not one of the two builders (the design check): `tools` instead of the builders'
// tools, `vars` more values for the role's prompt, `savedDocuments` to read the documents the builders got instead of
// Linear again, `neverAsk` to end with the status 'unstartable' instead of a question to Yoan when the task cannot
// start a session.
async function runSession(task, role, wt, budget, opts = {}) {
  const runtime = ensureRuntime();
  const sessions = task.sessions ?? {};
  // The implementer's fix rounds 4 and 5 run on Fable; every other session on its agent file's model (К7).
  const model = sessionModel({ role, round: task.stage === 'fix' ? task.round : 0 });
  const knowledge = knowledgeDir();
  const base = { role, pluginDir: runtime, sandboxFile: SANDBOX, budget, model, tools: [...COMMON_TOOLS, ...(REPO_TOOLS[task.repo] ?? [])], addDirs: knowledge ? [knowledge] : [], ...(opts.tools ? { tools: opts.tools } : {}) };
  let args;
  let id = sessions[role] && sessionExists(wt, sessions[role]) ? sessions[role] : null;
  if (sessions[role] && !id) log(`${task.issue}: ${role} session ${sessions[role]} has no transcript, so a new session starts`);
  const resumed = Boolean(id);
  if (id) {
    args = sessionArgs({ ...base, prompt: task.message || CONTINUE, resume: id });
  } else {
    // The Linear documents the task links, read now for their last version (INV-71). A document that cannot be read
    // stops the task with a question, before any session starts.
    const text = fs.readFileSync(task.brief, 'utf8').trim();
    const saved = opts.savedDocuments ? readJson(documentsFile(task), null) : null;
    const { docs, unreadable } = saved ? { docs: saved, unreadable: [] } : await readTaskDocuments(task, text);
    const gate = sessionGate({ text, unreadable });
    if (gate.action === 'ask' && opts.neverAsk) return { status: 'unstartable', text: gate.what, report: '', session: null };
    if (gate.action === 'ask') {
      await askYoan(task, {
        kind: 'documents', role,
        what: gate.what,
        todo: 'оправи задачата (критериите или линковете към документите) или достъпа до документа и пиши тук "опитай пак". Предложение: махни линка, ако документът вече не трябва.',
        ifNot: 'задачата стои, сесия не се пуска.',
      });
      return { status: 'asked', text: '', report: '', session: null };
    }
    fs.writeFileSync(documentsFile(task), JSON.stringify(docs));
    // The session gets its id up front and the queue remembers it, so a run cut off by a restart resumes it.
    id = crypto.randomUUID();
    // A frontend or backend task gets its role's rules after the prompt; any other task the prompt as it is (INV-103).
    const prompt = rolePrompt(fillTemplate(fs.readFileSync(path.join(HERE, 'prompts', `${role}.md`), 'utf8'), {
      ISSUE: task.issue, TASK: text, DOCUMENTS: documentsBlock(docs), WT: wt, REPO: task.repo, BRANCH: task.branch, TESTS: testsLine(task), ...(opts.vars ?? {}),
    }), task.role ?? null) + (knowledge ? `\n\n${knowledgeSection(knowledge, task.role ?? null)}` : '');
    const message = task.message && task.message !== CONTINUE ? task.message : '';
    args = sessionArgs({ ...base, prompt: message ? `${prompt}\n\n${message}` : prompt, sessionId: id });
    updateItem(task.issue, { sessions: { ...sessions, [role]: id } });
  }
  let started = new Date();
  let files = sessionFiles({ logsDir: path.join(STATE, 'logs'), issue: task.issue, role, started });
  const modelName = model ?? agentModel(runtime, role);
  markLock(task.issue, { role, startedAt: started.toISOString() });
  log(`${task.issue}: ${role} starts in ${wt}${resumed ? ' (resumed)' : ''}, cap $${budget}, model ${modelName}`);
  // Once claude runs, a restart resumes the session instead of repeating the instructions. Not before: a claude that
  // does not start leaves the step's message (findings, Yoan's answer) in the queue for the next try.
  const onStart = () => updateItem(task.issue, { message: CONTINUE, resumeNow: undefined });
  let { code, stdout, bytes, spawnError } = await runClaude(args, wt, files, role, onStart);
  if (spawnError) throw new Error(`claude did not start: ${spawnError.message}`);
  // Exit code 0 and no readable result: the output was cut, not the work. The same session is resumed once; a second
  // unreadable result is an error as before (INV-195 К4, К5).
  for (let tries = 0; ; tries += 1) {
    const step = unreadableResult({ code, stdout, bytes, tries });
    if (step?.action !== 'resume') break;
    ledger({ ...step.entry, issue: task.issue, role, stage: task.stage, branch: task.branch, session: id, exitCode: code, result: files.resultFile, log: files.logFile });
    log(`${task.issue}: ${role} left an unreadable result (${bytes} bytes); the same session is resumed once`);
    started = new Date();
    files = sessionFiles({ logsDir: path.join(STATE, 'logs'), issue: task.issue, role, started });
    markLock(task.issue, { role, startedAt: started.toISOString() });
    ({ code, stdout, bytes, spawnError } = await runClaude(sessionArgs({ ...base, prompt: step.message, resume: id }), wt, files, role, onStart));
    if (spawnError) throw new Error(`claude did not start: ${spawnError.message}`);
  }
  const logFile = files.logFile;
  const result = parseResult(stdout);
  const status = classify(result);
  const ended = new Date();
  const session = result.sessionId || id;
  const runCost = result.costUsd == null ? null : entryCosts([...readLedger(), { session, sessionCostUsd: result.costUsd }]).at(-1);
  ledger({
    issue: task.issue, role, stage: task.stage, branch: task.branch, session, model: modelName, started: started.toISOString(), ended: ended.toISOString(),
    minutes: minutesBetween(started, ended), status, exitCode: code, costUsd: runCost, sessionCostUsd: result.costUsd, turns: result.turns, result: files.resultFile, log: logFile,
  });
  log(`${task.issue}: ${role} ${status}${runCost == null ? '' : ` $${runCost.toFixed(2)}`}`);
  return { status, text: result.text, report: parseOutcome(result.text).report, session };
}

// Limit, error and question are the same for both roles. Returns true when the step ends here.
async function settleSession(task, role, r) {
  if (r.status === 'asked') return true; // no session started: runSession asked Yoan already
  if (r.status === 'limit') {
    const waits = (task.limitWaits ?? 0) + 1;
    if (waits > MAX_LIMIT_WAITS) {
      await askYoan(task, {
        kind: 'error', role,
        what: `лимитът на Max не се поднови след ${MAX_LIMIT_WAITS} изчаквания.`,
        todo: 'виж съобщението по-долу (може да е плащане или настройка, не лимит) и пиши тук "опитай пак", когато е наред.',
        ifNot: 'задачата стои.', details: r.text.slice(0, 1500),
      });
      return true;
    }
    const until = retryAt(r.text);
    limitUntil = Math.max(limitUntil, until.getTime());
    // Every wait for the limit is in the ledger, to see whether a bigger plan is needed (К4).
    ledger({ ...limitWaitEntry({ until, running: running.size }), issue: task.issue, role });
    updateItem(task.issue, { waitUntil: until.toISOString(), limitWaits: waits, message: CONTINUE, sessions: { ...(task.sessions ?? {}), [role]: r.session } });
    log(`${task.issue}: ${role} stopped by the Max limit; again at ${until.toString()}`);
    return true;
  }
  updateItem(task.issue, { limitWaits: undefined, waitUntil: undefined });
  if (r.status === 'error') {
    await askYoan(task, {
      kind: 'error', role,
      what: `сесията на ${role} спря с грешка.`,
      todo: 'прочети грешката по-долу и пиши тук "опитай пак" или какво да промени. Предложение: "опитай пак".',
      ifNot: 'задачата стои, нищо не се променя.',
      details: r.text.slice(0, 1500),
    });
    return true;
  }
  if (r.status === 'question') {
    // Only a БЛОК line goes to Yoan (INV-96 К2); any other question goes back to the same session at once, with the
    // sources (К1), and from the third one on with the agent's own proposal (К3). Linear gets nothing.
    // Counted per agent (К3: "агент ... пита за трети път").
    const asked = task.askedBy?.[role] ?? 0;
    const ask = { report: r.report, asked, mention: await yoanMention(), pr: task.pr ?? '' };
    let step = questionStep(ask);
    if (step.action === 'self') step = questionStep({ ...ask, sources: await sourcesMessage(task) });
    if (step.action === 'ask') {
      await askYoan(task, { kind: 'question', role, body: step.body });
      return true;
    }
    ledger({ issue: task.issue, status: 'answered', kind: 'question', auto: true, role, action: step.action });
    updateItem(task.issue, { askedBy: { ...(task.askedBy ?? {}), [role]: asked + 1 }, resumeNow: true, message: step.message, sessions: { ...(task.sessions ?? {}), [role]: r.session } });
    if (task.pr) await prComment(task, prReportBody({ issue: task.issue, report: r.report, title: `Въпрос на ${role}, върнат за решение от източниците` }));
    log(`${task.issue}: ${role} asked without БЛОК; it decides ${step.action === 'self' ? 'from the sources' : 'with its own proposal'} (${asked + 1})`);
    return true;
  }
  return false;
}

// The К1 message: the task's documents and the source documents (SOURCE_DOCUMENTS), read from Linear now.
async function sourcesMessage(task) {
  return selfDecideMessage(await sourceDocs(task));
}

async function sourceDocs(task) {
  const docs = [...(readJson(documentsFile(task), null) ?? [])];
  for (const source of SOURCE_DOCUMENTS) {
    const doc = await linearDocument(linear, source.slugId);
    if (!doc) log(`${task.issue}: the source "${source.title}" could not be read from Linear`);
    else if (!docs.some((d) => d.id === doc.id)) docs.push(doc);
  }
  return docs;
}

// A session that wrote outside its role gets one chance to put the files back; then Yoan is asked. A conflict with main
// left at the same time is its own sentence in the message (INV-186 К4) and counts as one of its tries.
async function guardFailed(task, role, violations, conflicts = []) {
  if (!task.guardRetry) {
    updateItem(task.issue, {
      guardRetry: 1,
      message: guardMessage({ violations, conflicts }),
      ...(conflicts.length ? { conflictTries: (task.conflictTries ?? 0) + 1 } : {}),
    });
    log(`${task.issue}: ${role} wrote outside its role; one more try`);
    return;
  }
  await askYoan(task, {
    kind: 'question', role,
    what: `${role} промени файлове извън ролята си и не ги върна.`,
    todo: 'виж файловете по-долу и пиши тук какво да направи. Предложение: "върни ги и продължи".',
    ifNot: 'задачата стои, нищо не се слива.',
    details: violations.join('\n'),
  });
}

// --- The steps ---

// test-author: the tests of a new task, or its answer when the implementer called a test wrong.
async function stepTests(task) {
  const wt = ensureWorktree(task);
  // test-author's conflict step on a copy whose merge of main is no longer open (a copy made again after a restart):
  // the runner merges main again, and the conflicts, if any, go on by role, so the merge is still one commit (К5).
  if (task.stage === 'tests-conflict' && !mergeInProgress(wt)) {
    log(`${task.issue}: the merge of main for test-author's conflicts is no longer open; main is merged again`);
    const again = await mergeMainAgain(task, wt);
    if (again.conflicts) return routeConflicts(task, wt, again.conflicts);
    updateItem(task.issue, { stage: 'publish', message: undefined, testConflictTries: undefined, conflictTries: undefined, freshConflict: undefined, guardRetry: undefined });
    return publish(readQueue().find((t) => t.issue === task.issue));
  }
  const before = git(wt, ['rev-parse', 'HEAD']);
  const r = await runSession(task, 'test-author', wt, await budgetFor(task));
  if (await settleSession(task, 'test-author', r)) return;
  // Checked before the runner settles test-author's conflict files, so that its own resolutions are checked too.
  const violations = guardViolations(wt, before, 'test-author');
  // A merge of main with conflicts in test files (INV-187): test-author's resolved files are staged, nothing is
  // committed until every conflict is resolved (К5: one merge commit).
  // A session that wrote outside its role gets nothing staged: its files stay its own on the next try.
  if (violations.length) return guardFailed(task, 'test-author', violations);
  // Only test-author's own conflict files are staged; the implementer's stay unmerged for its turn (Какво правим 4),
  // also a "deleted/changed" one, which has no markers and would otherwise count as "comes back".
  const merging = mergeInProgress(wt);
  if (merging) {
    settleConflicts(wt, conflictOwners(unmergedFiles(wt), guardPolicy())['test-author']);
    return testConflictsLeft(task, wt, unmergedFiles(wt));
  }
  const dispute = task.stage === 'tests-fix';
  // Committed here and pushed with the code: a PR never shows the implementer's work half done.
  const changed = await commitAll(wt, dispute ? `${task.issue}: tests, after the implementer's report` : `${task.issue}: tests from the task's criteria`);
  const next = { stage: dispute ? (task.afterDispute ?? 'code') : 'code', guardRetry: undefined, waitUntil: undefined, afterDispute: undefined };
  if (changed) {
    const files = gitZ(wt, ['diff', '--no-renames', '--name-only', '-z', `${before}..HEAD`]);
    Object.assign(next, { testsCommit: git(wt, ['rev-parse', 'HEAD']), testFiles: [...new Set([...(task.testFiles ?? []), ...files])] });
  }
  if (!dispute) next.testReport = r.report;
  else next.lastDispute = r.report;
  next.message = dispute
    ? `test-author answered your report about the tests:\n\n${r.report}\n\n${r.status === 'keep' ? `The test stays as it is: implement to it.${(task.disputes ?? 0) > MAX_DISPUTES ? ' This decision is final: the task does not wait for Yoan.' : ' If you still think the task says otherwise, end with RESULT: TEST_WRONG and the reason.'}` : `test-author changed the tests${changed ? ` (commit ${next.testsCommit.slice(0, 10)})` : ''}: run them again.`} Then finish the same instructions, ending with the RESULT line.`
    : undefined;
  updateItem(task.issue, next);
  log(`${task.issue}: tests ${changed ? 'committed' : 'unchanged'}; next ${next.stage}`);
}

// The implementer: the code until the tests pass, or a fix round. Then the runner commits, pushes and opens the PR.
async function stepCode(task) {
  const wt = ensureWorktree(task);
  const before = git(wt, ['rev-parse', 'HEAD']);
  const r = await runSession(task, 'implementer', wt, await budgetFor(task));
  if (await settleSession(task, 'implementer', r)) return;
  // The role check comes before the runner stages this session's resolutions: a conflict file already staged counts as
  // settled by the runner after an earlier step (INV-187 К5), so the implementer's own ones must still be unmerged here.
  const violations = guardViolations(wt, before, 'implementer');
  // A conflict is resolved by its content: files without markers are staged here, before the conflict check (INV-186 К10).
  // A session that wrote outside its role gets nothing staged, so that its files stay its own on the next try.
  const merging = mergeInProgress(wt);
  const { unresolved } = !merging ? { unresolved: [] } : violations.length ? openConflicts(wt) : settleConflicts(wt);
  if (violations.length) return guardFailed(task, 'implementer', violations, unresolved);
  if (unresolved.length) return conflictLeft(task, wt, unresolved);
  if (r.status === 'test_wrong') {
    // The implementer's work so far is kept in a commit, so that test-author's diff is only its own.
    await commitAll(wt, `${task.issue}: work in progress, before test-author's answer`);
    const disputes = (task.disputes ?? 0) + 1;
    if (disputes > MAX_DISPUTES + 1) {
      // test-author already decided for good (К6): the implementer goes on with the tests as they are.
      updateItem(task.issue, {
        disputes, guardRetry: undefined, resumeNow: true,
        message: `test-author already decided the disagreement about the tests for good, and the task does not wait for Yoan:\n\n${task.lastDispute ?? ''}\n\nImplement to the tests as they are and finish the same instructions, ending with the RESULT line. Write in your summary which test you still think is wrong and why, for the reviewer.`,
      });
      log(`${task.issue}: the implementer calls a test wrong again; test-author's decision stands`);
      return;
    }
    const final = disputes > MAX_DISPUTES;
    // From the third time on, test-author decides for good by the task's criteria (К6): no question to Yoan.
    const toTestAuthor = `The implementer says a test is wrong:\n\n${r.report}\n\nCheck it against the task's criteria. If the implementer is right, fix the test and end with RESULT: DONE. If the test is right, leave it and explain why for the implementer, ending with RESULT: KEEP.${final ? ' This is the last round of this disagreement: your decision is final and the task does not wait for Yoan.' : ''}`;
    updateItem(task.issue, { stage: 'tests-fix', afterDispute: task.stage, disputes, guardRetry: undefined, message: toTestAuthor });
    log(`${task.issue}: the implementer calls a test wrong; back to test-author (${disputes}/${MAX_DISPUTES}${final ? ', final' : ''})`);
    return;
  }
  const round = task.round ?? 0;
  // Every note of the review needs the implementer's line; the missing ones go back to the same session once (К3).
  let threadAnswers;
  if (task.stage === 'fix' && task.notes?.length) {
    const reports = [...(task.noteReports ?? []), r.report];
    const report = reports.join('\n\n');
    const step = answerStep({ notes: task.notes, report, attempt: reports.length });
    if (step.action === 'remind') {
      updateItem(task.issue, { noteReports: reports, resumeNow: true, message: step.message, guardRetry: undefined, sessions: { ...(task.sessions ?? {}), implementer: r.session } });
      log(`${task.issue}: the implementer gave no line for note(s) ${step.missing.join(', ')}; it adds them`);
      return;
    }
    threadAnswers = { notes: task.notes, report };
  }
  const designRound = task.stage === 'design-fix';
  await commitAll(wt, task.stage === 'fix' ? `${task.issue}: fix round ${round}` : designRound ? `${task.issue}: design round ${task.designRounds ?? 1}` : `${task.issue}: ${task.title}`);
  if (git(wt, ['rev-list', '--count', 'origin/main..HEAD']) === '0') {
    await askYoan(task, {
      kind: 'question', role: 'implementer',
      what: 'implementer свърши без нито една промяна, така че няма PR: какво да направи?',
      todo: 'уточни "Какво правим" в задачата и пиши тук "опитай пак".',
      ifNot: 'задачата стои.',
      details: r.report,
    });
    return;
  }
  // A frontend task whose web files changed since the last design check, or that comes from a design round, is
  // compared with the prototype before the push (design-check.mjs); every other task is pushed as before.
  const design = designCheckStep({ role: task.role ?? null, files: filesSinceDesignCheck(task, wt), hasPrototype: Boolean(prototypeIndex()), afterDesignRound: designRound });
  if (design.log) log(`${task.issue}: ${design.log}`);
  // A design round's report joins the one it follows: before the PR the summary of the code, after it the fix round's.
  const reports = (first) => [first, r.report].filter(Boolean).join('\n\n');
  updateItem(task.issue, {
    stage: design.action === 'check' ? 'design' : 'publish', guardRetry: undefined, conflictTries: undefined, freshConflict: undefined,
    message: design.action === 'check' && designRound ? designRecheckMessage({ review: task.designReview, report: r.report }) : undefined,
    ...(task.stage === 'code' ? { report: r.report } : designRound && !task.pr ? { report: reports(task.report) } : { fixReport: designRound ? reports(task.fixReport) : threadAnswers?.report ?? r.report }),
    ...(threadAnswers ? { threadAnswers, notes: undefined, noteReports: undefined } : {}),
  });
  if (design.action === 'check') return log(`${task.issue}: the design check comes before the push`);
  await publish(readQueue().find((t) => t.issue === task.issue));
}

// The prototype's picture index in the knowledge folder; null when the folder or the file is missing.
function prototypeIndex() {
  const dir = knowledgeDir();
  const file = dir ? path.join(dir, PROTOTYPE_INDEX) : null;
  return file && fs.existsSync(file) ? file : null;
}

// The files the branch changed since the last design check, or against main before the first one.
function filesSinceDesignCheck(task, wt) {
  if (task.designSha) {
    try {
      return gitZ(wt, ['diff', '--no-renames', '--name-only', '-z', `${task.designSha}..HEAD`]);
    } catch {
      // the commit of the last check is gone (a copy made again): compare with main
    }
  }
  return gitZ(wt, ['diff', '--no-renames', '--name-only', '-z', 'origin/main...HEAD']);
}

// The design check (design-check.mjs): a read-only session of the role design-reviewer compares the screen with the
// prototype. A check that does not pass goes back to the implementer as a design round (stage design-fix, not one of
// the review's fix rounds), at most MAX_DESIGN_ROUNDS times; then the PR is pushed with what is open written in its
// description. The step never asks Yoan: a session that fails or gives no readable answer is skipped with a line in
// the PR, and the task goes on.
async function stepDesign(task) {
  const wt = ensureWorktree(task);
  const head = git(wt, ['rev-parse', 'HEAD']);
  const files = webFiles(gitZ(wt, ['diff', '--no-renames', '--name-only', '-z', 'origin/main...HEAD']));
  // The folder went away after the implementer's step: skipped with one line, the task goes on as it was.
  if (!prototypeIndex()) {
    log(`${task.issue}: ${PROTOTYPE_MISSING}`);
    updateItem(task.issue, { stage: 'publish', message: undefined });
    return publish(readQueue().find((t) => t.issue === task.issue));
  }
  // A session that cannot start (the task's text lost its criteria) is a check without a result, never a question.
  const r = await runSession(task, DESIGN_ROLE, wt, DESIGN_BUDGET_USD, { tools: [...DESIGN_TOOLS], savedDocuments: true, neverAsk: true, vars: { FILES: files.join('\n') } });
  // The Max limit is waited for like in every step; a limit that does not reset skips the check instead of asking.
  if (r.status === 'limit' && (task.limitWaits ?? 0) < MAX_LIMIT_WAITS) {
    await settleSession(task, DESIGN_ROLE, r);
    return;
  }
  const rounds = task.designRounds ?? 0;
  // A session that ended without its RESULT line may still hold the answer; an error or a spent cap holds none.
  const result = r.status === 'done' || r.status === 'question' ? designResult(r.text, { rounds }) : null;
  const step = designStep({ result, rounds, review: r.report });
  ledger({
    issue: task.issue, role: DESIGN_ROLE, status: 'design', verdict: result?.verdict ?? 'UNREAD', score: result?.score ?? null, round: rounds,
    screens: result?.screens ?? [], findings: (result?.findings ?? []).slice(0, 12), sha: head, ended: new Date().toISOString(),
  });
  // Every check is a session of its own: a later one starts fresh and gets the earlier review in its message.
  const sessions = { ...(task.sessions ?? {}) };
  delete sessions[DESIGN_ROLE];
  const common = { sessions, designSha: head, designNote: step.note, limitWaits: undefined, waitUntil: undefined, guardRetry: undefined };
  if (step.action === 'fix') {
    updateItem(task.issue, { ...common, stage: 'design-fix', designRounds: step.round, designReview: r.report, message: step.message });
    log(`${task.issue}: the design check did not pass (score ${result.score}); design round ${step.round} goes to the implementer`);
    return;
  }
  updateItem(task.issue, { ...common, stage: 'publish', designReview: undefined, message: undefined });
  log(`${task.issue}: the design check ${result ? `ended ${result.verdict} (score ${result.score})${result.verdict === 'FAIL' ? '; its open findings go into the PR' : ''}` : 'gave no result; the task goes on unchecked'}`);
  await publish(readQueue().find((t) => t.issue === task.issue));
}

// A conflict with main the implementer's session left (INV-186): the same session gets the conflict message up to 3
// times (К1); then the runner merges main again and, with a conflict again, starts a new implementer session with both
// versions of each file (К2); only when that session leaves it too does Yoan get a БЛОК (К3).
async function conflictLeft(task, wt, files) {
  const tries = task.conflictTries ?? 0;
  const fresh = Boolean(task.freshConflict);
  const ask = { files, tries, fresh, pr: task.pr ?? '', mention: await yoanMention() };
  let step = conflictStep(ask);
  if (step.action === 'fresh') {
    const again = await mergeMainAgain(task, wt);
    if (again.merged) {
      updateItem(task.issue, { stage: 'publish', message: undefined, guardRetry: undefined, conflictTries: undefined, freshConflict: undefined });
      log(`${task.issue}: main merged again without conflicts`);
      await publish(readQueue().find((t) => t.issue === task.issue));
      return;
    }
    // The new merge has conflicts in test files again: test-author resolves them first, then the new implementer
    // session gets the rest (INV-187 К3).
    if (conflictTurn(conflictOwners(again.conflicts, guardPolicy())).role === 'test-author') {
      return routeConflicts({ ...task, freshConflict: true }, wt, again.conflicts);
    }
    step = conflictStep({ ...ask, files: again.conflicts, sides: conflictSides(wt, again.conflicts) });
  }
  if (step.action === 'ask') {
    await askYoan(task, { kind: 'conflict', role: 'implementer', body: step.body, details: `conflict with main in ${files.join(', ')}` });
    return;
  }
  if (step.action === 'fresh') {
    updateItem(task.issue, {
      message: step.message, freshConflict: true, conflictTries: undefined, resumeNow: true,
      sessions: { ...(task.sessions ?? {}), implementer: undefined },
    });
    log(`${task.issue}: the conflict with main stayed after ${tries} tries; main merged again, a new implementer session gets both sides`);
    return;
  }
  updateItem(task.issue, { conflictTries: tries + 1, message: step.message, resumeNow: true });
  log(`${task.issue}: the merge of main still has conflicts in ${files.join(', ')}; back to the same session (${tries + 1}/${MAX_CONFLICT_TRIES})`);
}

// The conflicts of a merge of main, by who resolves them (INV-187 Какво правим 2, 4): the files the implementer may
// not write go to test-author first, with both versions and what main changed; then the implementer gets the rest;
// with nothing left the runner commits the merge once and pushes. A task with freshConflict set gives the implementer
// a new session with both versions (INV-186 К2) instead of a fix round.
async function routeConflicts(task, wt, files) {
  const turn = conflictTurn(conflictOwners(files, guardPolicy()));
  if (turn.role === 'test-author') {
    const step = testConflictStep({ files: turn.files, details: conflictDetails(wt, turn.files), tries: 0, pr: task.pr ?? '' });
    updateItem(task.issue, {
      stage: 'tests-conflict', message: step.message, testConflictTries: 1, freshConflict: task.freshConflict || undefined,
      guardRetry: undefined, conflictTries: undefined, resumeNow: true,
    });
    log(`${task.issue}: the merge of main has conflicts in test files (${turn.files.join(', ')}); test-author resolves them first`);
    return;
  }
  updateItem(task.issue, { testConflictTries: undefined, guardRetry: undefined });
  if (turn.role === 'implementer') {
    // A "deleted/changed" file has no markers: the implementer gets it in words and chooses (Какво правим 3).
    const note = deletedConflictNote(conflictDetails(wt, turn.files));
    if (!task.freshConflict) return fixRound(task, { conflict: turn.files, note });
    const fresh = freshConflictMessage(conflictSides(wt, turn.files));
    updateItem(task.issue, {
      stage: 'fix', message: note ? `${fresh}\n\n${note}` : fresh, freshConflict: true, conflictTries: undefined, resumeNow: true,
      sessions: { ...(task.sessions ?? {}), implementer: undefined },
    });
    log(`${task.issue}: a new implementer session gets both sides of ${turn.files.join(', ')}`);
    return;
  }
  await commitAll(wt, `${task.issue}: merge main`);
  updateItem(task.issue, { stage: 'publish', message: undefined, conflictTries: undefined, freshConflict: undefined });
  log(`${task.issue}: every conflict with main is resolved; the merge is committed`);
  await publish(readQueue().find((t) => t.issue === task.issue));
}

// test-author's step on a merge of main (INV-187): its conflict files still unresolved go back to it, up to 3 messages
// in all, then Yoan gets a БЛОК (К6); once they are resolved the conflicts go on as routeConflicts says (К5).
async function testConflictsLeft(task, wt, unresolved) {
  const turn = conflictTurn(conflictOwners(unresolved, guardPolicy()));
  if (turn.role !== 'test-author') return routeConflicts(task, wt, unresolved);
  const tries = task.testConflictTries ?? 0;
  const step = testConflictStep({ files: turn.files, details: conflictDetails(wt, turn.files), tries, pr: task.pr ?? '', mention: await yoanMention() });
  if (step.action === 'ask') {
    await askYoan(task, { kind: 'conflict', role: 'test-author', body: step.body, details: `conflict with main in ${turn.files.join(', ')}` });
    return;
  }
  updateItem(task.issue, { testConflictTries: tries + 1, message: step.message, resumeNow: true, guardRetry: undefined });
  log(`${task.issue}: the merge of main still has conflicts in test files (${turn.files.join(', ')}); back to test-author (${tries + 1}/${MAX_CONFLICT_TRIES})`);
}

// The merge of main started over from the branch's last commit: the conflict work of the session that did not
// finish it is dropped, and the new session starts from git's markers.
async function mergeMainAgain(task, wt) {
  const env = await botEnv();
  if (mergeInProgress(wt)) git(wt, ['merge', '--abort'], env);
  git(wt, ['reset', '-q', '--hard', 'HEAD'], env);
  git(wt, ['fetch', '-q', 'origin'], env);
  try {
    git(wt, [...NO_HOOKS, 'merge', '-q', '--no-edit', 'origin/main'], env);
    return { merged: true };
  } catch {
    const conflicts = unmergedFiles(wt);
    if (conflicts.length) return { conflicts };
    throw new Error('git merge origin/main failed without conflicts');
  }
}

// Push and PR, apart from the session: when GitHub fails here, the runner tries again without a new session.
async function publish(task) {
  const wt = ensureWorktree(task);
  const sha = await push(task, wt);
  const known = task.pr ?? (await existingPr(task));
  const pr = known ?? (await openPr(task, task.report));
  // The reviewer reads the summary from the description: after a fix round "Какво е направено" is the round's report,
  // also when the round changed no file; an empty report leaves the description as it is (INV-191 К1-К3).
  if (task.pr && task.fixReport) await editPrBody({ ...task, pr }, (body) => replaceDoneSection(body, task.fixReport));
  // The design check's line or open findings, for the reviewer in CI; openPr writes them into a new PR itself.
  if (known && task.designNote) await editPrBody({ ...task, pr }, (body) => withDesignSection(body, designSection(task.designNote)));
  updateItem(task.issue, {
    stage: 'review', pr, pushedSha: sha, reviewSince: new Date().toISOString(), reviewReruns: undefined, rerunAt: undefined, stuckReruns: undefined,
    // No new commit since the last review (the implementer changed nothing after an answer or a finding): the review
    // job runs again on the same head, with Yoan's answer in the PR description.
    needsReviewRerun: task.pr && sha === task.pushedSha ? true : undefined,
  });
  log(`${task.issue}: pushed ${sha.slice(0, 10)}; the reviewer reads ${pr}`);
  // The implementer's answers to the review's notes, with the pushed commit (INV-102 К1).
  if (task.threadAnswers) await answerNotes({ ...task, pr }, sha);
  // The implementer's report of a fix round goes to the PR, where the discussion of the code is (INV-96).
  if (task.fixReport && (await prComment({ ...task, pr }, prReportBody({ issue: task.issue, report: task.fixReport, title: `Кръг ${task.round ?? ''}: отчетът на implementer` })))) {
    updateItem(task.issue, { fixReport: undefined });
  }
}

// A comment by the bot on the task's PR; false when GitHub refused it.
async function prComment(task, body) {
  const file = path.join(os.tmpdir(), `invoicely-pr-${task.issue}-comment.md`);
  fs.writeFileSync(file, body);
  try {
    await gh(['pr', 'comment', task.pr, '--body-file', file], { asBot: true, cwd: repoDir(task) });
    return true;
  } catch (error) {
    log(`${task.issue}: the PR comment was not written: ${error.message.split('\n')[0]}`);
    return false;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// --- The review's threads on the PR (INV-102) ---

// GitHub's GraphQL as the bot: gives `data` and throws on an API error.
async function ghGraphql(task, query, vars = {}) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [name, value] of Object.entries(vars)) args.push(typeof value === 'string' ? '-f' : '-F', `${name}=${value}`);
  const out = await gh(args, { asBot: true, json: true, cwd: repoDir(task) });
  if (out?.errors?.length) throw new Error(`GraphQL: ${out.errors.map((e) => e.message).join('; ')}`);
  return out?.data;
}

function botLogin() {
  const slug = appSettings(STATE)?.slug;
  return slug ? `${slug}[bot]` : BOT;
}

// What runThreadActions and readThreads need for the task's PR. A comment GitHub refused is logged by prComment.
function threadTools(task, number) {
  const [owner, repo] = (repoSlug(repoDir(task)) ?? '').split('/');
  return {
    owner, repo, number: Number(number ?? /\/pull\/(\d+)/.exec(task.pr ?? '')?.[1]),
    graphql: (query, vars) => ghGraphql(task, query, vars),
    comment: (body) => threadComment(task, body),
    log: (text) => log(`${task.issue}: ${text}`),
  };
}

async function threadComment(task, body) {
  if (!(await prComment(task, body))) throw new Error('the PR comment was not written');
}

// A review that did not pass: threads in which the reviewer wrote after the bot's reply are reopened (К4), and the
// open threads and the findings of the review's text become the numbered notes of the fix round.
async function roundNotes(task, review) {
  const tools = threadTools(task);
  const bot = botLogin();
  let threads = await readThreads(tools);
  const reopen = reopenActions({ threads, bot });
  if (reopen.length) {
    await runThreadActions({ ...tools, actions: reopen });
    const ids = new Set(reopen.map((a) => a.threadId));
    threads = threads.map((t) => (ids.has(t.id) ? { ...t, isResolved: false } : t));
    log(`${task.issue}: ${reopen.length} review thread(s) reopened`);
  }
  return reviewNotes({ threads, reviewText: review, bot });
}

// After the push of a fix round: the implementer's lines as the bot's replies, resolves and one comment (К1, К2, К9).
async function answerNotes(task, sha) {
  const answers = task.threadAnswers;
  if (!answers?.notes?.length) return;
  const step = answerStep({ notes: answers.notes, report: answers.report, sha, attempt: ANSWER_ATTEMPTS });
  await runThreadActions({ ...threadTools(task), actions: step.actions });
  // The notes without a thread count in the summary too: tally reads only the threads.
  const answered = new Map(noteAnswers(answers.report).map((a) => [a.n, a]));
  const textTally = { fixed: 0, rejected: 0, ...(task.textTally ?? {}) };
  for (const note of answers.notes.filter((n) => !n.threadId)) {
    const a = answered.get(note.n);
    if (a) textTally[a.fixed ? 'fixed' : 'rejected'] += 1;
  }
  updateItem(task.issue, { threadAnswers: undefined, textTally });
  log(`${task.issue}: answered ${answers.notes.length} review note(s) on ${task.pr}`);
}

// At PASS, before the merge: the open threads are closed, the warnings become a Linear task and the summary is the
// bot's last comment (К5, К6, К7). Nothing here stops the merge (К8).
async function closeReview(task, d, number) {
  if (task.passSummarySha === d.sha) return;
  try {
    const tools = threadTools(task, number);
    const threads = await readThreads(tools);
    const warnings = reviewWarnings(reviewText(d.reviewEntry?.body));
    // A task per review's leftover nits bred more of the same (01.12.2026: 188 -> 193 -> 197): off unless config.json
    // says debtTasks: true. The nits stay written in the PR and are counted in the summary.
    const debt = task.debtIssue ?? (wantsDebtTask(config) ? await createDebtIssue(task, warnings) : null);
    const counts = tally({ threads, bot: botLogin() });
    const rounds = readLedger().filter((e) => e.issue === task.issue && e.status === 'review' && (!task.since || Date.parse(e.ended) >= Date.parse(task.since))).length;
    const summary = summaryComment({
      rounds: Math.max(rounds, 1), fixed: counts.fixed + (task.textTally?.fixed ?? 0), rejected: counts.rejected + (task.textTally?.rejected ?? 0),
      warnings: warnings.length, debt, score: d.reviewEntry?.marker?.score ?? null,
    });
    await runThreadActions({ ...tools, actions: passActions({ threads, summary }) });
    updateItem(task.issue, { passSummarySha: d.sha });
  } catch (error) {
    log(`${task.issue}: closing the review threads failed, the merge goes on: ${error.message.split('\n')[0]}`);
  }
}

// The Linear task for the warnings of the PASS review, in Backlog in the merged task's project; its key or null.
async function createDebtIssue(task, warnings) {
  if (!warnings.length) return null;
  try {
    const issue = (await linear('query($id:String!){issue(id:$id){id project{id} team{id states{nodes{id name}}}}}', { id: task.issue }))?.issue;
    if (!issue) return null;
    const debt = debtIssue({ issue: task.issue, pr: task.pr, warnings, projectId: issue.project?.id ?? null });
    const state = issue.team?.states?.nodes?.find((s) => s.name === debt.state);
    const input = { teamId: issue.team.id, title: debt.title, description: debt.description, ...(state ? { stateId: state.id } : {}), ...(debt.projectId ? { projectId: debt.projectId } : {}) };
    const created = (await linear('mutation($input:IssueCreateInput!){issueCreate(input:$input){issue{identifier}}}', { input }))?.issueCreate?.issue?.identifier ?? null;
    if (!created) return null;
    updateItem(task.issue, { debtIssue: created });
    // The debt is for the same repo as the merged task.
    if (task.repo === 'invoicely-agents') await addLabel(created, 'invoicely-agents');
    log(`${task.issue}: ${warnings.length} warning(s) of the review are in ${created}`);
    return created;
  } catch (error) {
    log(`${task.issue}: the debt task was not created: ${error.message.slice(0, 300)}`);
    return null;
  }
}

// The agents' whole report, as a PR comment before the merge (К10): Linear gets only the short summary.
async function postReport(task) {
  if (task.reportPosted) return;
  const report = [
    task.testReport ? `### test-author\n\n${task.testReport}` : '',
    task.report ? `### implementer\n\n${task.report}` : '',
  ].filter(Boolean).join('\n\n');
  if (await prComment(task, prReportBody({ issue: task.issue, report }))) updateItem(task.issue, { reportPosted: true });
}

async function existingPr(task) {
  const slug = repoSlug(repoDir(task));
  const open = await gh(['pr', 'list', '--repo', slug, '--head', task.branch, '--state', 'open', '--json', 'url'], { json: true, cwd: repoDir(task) });
  return open[0]?.url ?? null;
}

// The PR's description is the task itself (the reviewer's brief) and the implementer's summary.
async function openPr(task, report) {
  const file = path.join(os.tmpdir(), `invoicely-pr-${task.issue}.md`);
  const text = fs.readFileSync(task.brief, 'utf8').trim();
  const head = [
    '## Задачата', '', text, '',
    '## Какво е направено', '', report || '(няма резюме)', '',
    `## Тестове (test-author)`, '', testsLine(task), '',
  ].join('\n');
  const tail = `Linear: ${task.issue}`;
  // The role's rules and the files outside its bounds, for the reviewer to check (INV-103 К4, К5).
  const files = gitZ(ensureWorktree(task), ['diff', '--no-renames', '--name-only', '-z', 'origin/main...HEAD']);
  // The design check's line or open findings come first (design-check.mjs).
  const role = [designSection(task.designNote), prRoleSection(task.role ?? null), boundsFindings(outOfBounds(task.role ?? null, files))].filter(Boolean).join('\n\n');
  const roleLength = role ? role.length + 1 : 0;
  // The documents the agents got, for the reviewer in CI (INV-71); within GitHub's limit for the whole description.
  const docs = readJson(documentsFile(task), null) ?? (await readTaskDocuments(task, text)).docs;
  const section = prDocumentsSection(docs, PR_BODY_LIMIT - head.length - roleLength - tail.length - 4);
  const body = [head, ...(role ? [role, ''] : []), ...(section ? [section, ''] : []), tail].join('\n');
  fs.writeFileSync(file, body);
  try {
    const slug = repoSlug(repoDir(task));
    const out = await gh(['pr', 'create', '--repo', slug, '--base', 'main', '--head', task.branch, '--title', `${task.issue}: ${task.title}`, '--body-file', file], { asBot: true, cwd: repoDir(task) });
    const url = /https:\/\/github\.com\/\S+\/pull\/\d+/.exec(out)?.[0];
    if (!url) throw new Error(`gh pr create gave no PR URL: ${out.slice(0, 200)}`);
    return url;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// --- The review, CI and the merge ---

async function rerunReview(task, check) {
  const job = /\/job\/(\d+)/.exec(check?.link ?? '')?.[1];
  if (!job) return false;
  const slug = repoSlug(repoDir(task));
  try {
    await gh(['api', '-X', 'POST', `repos/${slug}/actions/jobs/${job}/rerun`], { asBot: true });
  } catch {
    // The App may not rerun jobs (actions: read): Yoan's gh does it.
    await gh(['api', '-X', 'POST', `repos/${slug}/actions/jobs/${job}/rerun`]);
  }
  return true;
}

async function fixRound(task, { review = null, failed = [], conflict = null, checks = null, cwd = AGENTS_REPO, note = '' }) {
  const round = (task.round ?? 0) + 1;
  // The failed lines of the red checks' CI log (INV-101); a log gh cannot give does not stop the round.
  const failedLog = failed.length ? await ciLog({ checks, gh: (args) => gh(args, { cwd }) }) : '';
  if (failedLog) log(`${task.issue}: CI log attached (${failedLog.length} characters)`);
  // Rounds 1 to 5 are fixes; after the fifth the task goes to Yoan as a БЛОК with the PR link (К5).
  const step = roundStep({ round, pr: task.pr, mention: await yoanMention(), review, failed, conflict, ciLog: failedLog });
  if (step.action === 'ask') {
    await askYoan(task, { kind: 'rounds', role: 'implementer', body: step.body });
    return;
  }
  // The reviewer's notes, numbered, each answered by the implementer with a line the runner posts in its thread (INV-102).
  const notes = review ? await roundNotes(task, review).catch((error) => {
    log(`${task.issue}: the review's notes could not be numbered, the round goes on without them: ${error.message.split('\n')[0]}`);
    return [];
  }) : [];
  // A "deleted/changed" conflict in the implementer's files, in words (INV-187 Какво правим 3).
  const withNote = note ? `${step.message}\n\n${note}` : step.message;
  const message = notes.length ? `${withNote}\n\n${notesBlock(notes)}` : withNote;
  updateItem(task.issue, {
    stage: 'fix', round, message, reviewReruns: undefined, waitUntil: undefined, limitWaits: undefined,
    notes: notes.length ? notes : undefined, noteReports: undefined, mainMergedForRed: undefined,
  });
  log(`${task.issue}: fix round ${round}${review ? ` (review, ${notes.length} note(s))` : ''}${failed.length ? ` (${failed.join(', ')})` : ''}${conflict ? ' (conflict with main)' : ''}`);
}

// main moved on and the PR conflicts with it: the runner merges main into the copy. A clean merge is pushed; otherwise
// the merge stays open with git's conflict markers and the implementer resolves them in a fix round.
async function mergeMain(task) {
  const wt = ensureWorktree(task);
  const merged = mergeOriginMain(wt, await botEnv());
  if (!merged.merged) return merged;
  const sha = await push(task, wt);
  updateItem(task.issue, { pushedSha: sha, reviewSince: new Date().toISOString() });
  return { merged: true };
}

function recordReview(task, review) {
  if (readLedger().some((e) => e.status === 'review' && e.reviewId === review.id)) return;
  ledger({
    issue: task.issue, status: 'review', reviewId: review.id, round: task.round ?? 0, verdict: review.marker.verdict,
    sha: review.marker.sha, costUsd: review.marker.costUsd, pr: task.pr, findings: findingLines(reviewText(review.body)).slice(0, 10),
  });
}

// One look at every PR that waits for its review. Needs no session, so it runs between sessions. A PR on which GitHub
// or git keeps failing is not left to wait forever: after a few rounds Yoan is told.
async function processReviews() {
  for (const task of readQueue().filter((t) => t.stage === 'review')) {
    try {
      await processReview(task);
      if (task.reviewErrors) updateItem(task.issue, { reviewErrors: undefined });
    } catch (error) {
      const errors = (task.reviewErrors ?? 0) + 1;
      log(`${task.issue}: review step failed (${errors}/${MAX_REVIEW_ERRORS}): ${error.message.split('\n')[0]}`);
      if (errors < MAX_REVIEW_ERRORS) {
        updateItem(task.issue, { reviewErrors: errors });
        continue;
      }
      updateItem(task.issue, { reviewErrors: undefined });
      await reviewStuck(task, null, `runner-ът не може да продължи с ${task.pr}: GitHub или git отказват ${MAX_REVIEW_ERRORS} пъти подред.`, error.message.slice(0, 1500));
    }
  }
}

// A stuck review runs once more by itself; stuck again, the task goes to Yoan (К8).
async function reviewStuck(task, check, what, details = '') {
  const reruns = task.stuckReruns ?? 0;
  if (reviewStuckStep({ reruns }).action === 'ask') {
    return askYoan(task, {
      kind: 'review_stuck', role: 'reviewer', what,
      todo: 'виж PR-а и пиши тук "опитай пак", когато е наред.', ifNot: 'PR-ът стои и не се слива.', details,
    });
  }
  let rerun = false;
  try {
    rerun = await rerunReview(task, check);
  } catch (error) {
    log(`${task.issue}: the review job did not start again: ${error.message.split('\n')[0]}`);
  }
  const now = new Date().toISOString();
  updateItem(task.issue, { stuckReruns: reruns + 1, reviewSince: now, ...(rerun ? { rerunAt: now } : {}) });
  log(`${task.issue}: the review is stuck (${what}); the runner tries once more${rerun ? ', the review job runs again' : ''}`);
  return undefined;
}

async function processReview(task) {
  const cwd = repoDir(task);
  const slug = repoSlug(cwd);
  const view = await gh(['pr', 'view', task.pr, '--json', 'number,state,headRefOid,mergeable'], { json: true, cwd });
  let checks = null;
  try {
    checks = await gh(['pr', 'checks', task.pr, '--json', 'name,bucket,link'], { json: true, cwd });
  } catch {
    // no checks reported yet, or GitHub did not answer: the decision waits
  }
  const reviews = await gh(['api', `repos/${slug}/pulls/${view.number}/reviews?per_page=100`], { json: true, cwd });
  const d = reviewDecision({ task, view, checks, reviews, limitUntil, timeoutMinutes: REVIEW_TIMEOUT_MINUTES, maxLimitWaits: MAX_LIMIT_WAITS });
  if (d.reviewEntry) recordReview(task, d.reviewEntry);
  const reviewCheck = checks?.find((c) => isReviewCheck(c.name));
  switch (d.action) {
    case 'wait':
      return undefined;
    case 'finish':
      return finish(task);
    case 'closed':
      ledger({ issue: task.issue, status: 'closed', pr: task.pr });
      updateItem(task.issue, null);
      await comment(task.issue, `**Спряно.** PR-ът ${task.pr} е затворен, затова runner-ът извади задачата от опашката. Върни я в Ready, за да започне отначало на нов клон.`);
      return undefined;
    case 'merge-main': {
      const merged = await mergeMain(task);
      if (merged.merged) log(`${task.issue}: merged main into the PR itself; the reviewer looks again`);
      else await routeConflicts(task, ensureWorktree(task), merged.conflicts);
      return undefined;
    }
    case 'rerun':
      if (!(await rerunReview(task, reviewCheck))) {
        return reviewStuck(task, reviewCheck, `ревюто на ${task.pr} трябва да се пусне пак, а runner-ът не намира job-а.`);
      }
      updateItem(task.issue, { ...d.set, rerunAt: new Date().toISOString(), reviewSince: new Date().toISOString() });
      log(`${task.issue}: the review job runs again`);
      return undefined;
    case 'limit-wait':
      ledger({ ...limitWaitEntry({ until: d.until, running: running.size }), issue: task.issue, role: 'reviewer' });
      updateItem(task.issue, { waitUntil: d.until, limitWaits: (task.limitWaits ?? 0) + 1 });
      log(`${task.issue}: the review waits for the Max limit; again at ${d.until}`);
      return undefined;
    case 'question':
      return reviewerQuestion(task, d.text, reviewCheck);
    case 'fix': {
      // A red check on a branch behind main meets the current main first: GitHub reruns a job on the PR's old merge
      // with main, so a fix already in main shows only after a new push (INV-191 К4). Not a fix round (К5); still red
      // after it, the fix round starts (К6); nothing new in main, it starts at once (К8).
      const failed = d.failed ?? [];
      const merged = Boolean(task.mainMergedForRed);
      const ahead = failed.length > 0 && !merged && mainAhead(ensureWorktree(task), await botEnv());
      const step = redCiStep({ issue: task.issue, failed, mainAhead: ahead, merged });
      if (step.action === 'merge-main') {
        const result = await mergeMain(task);
        // A conflict goes the conflicts' way, as for a PR in conflict with main (К7).
        if (!result.merged) return routeConflicts(task, ensureWorktree(task), result.conflicts);
        updateItem(task.issue, step.set);
        log(step.line);
        return undefined;
      }
      return fixRound(task, { review: d.review ?? null, failed, checks, cwd });
    }
    case 'merge':
      // The agents' whole report goes to the PR first (К10).
      await postReport(task);
      // Then the threads are closed, the warnings become a task and the summary is the bot's last comment (INV-102).
      await closeReview(task, d, view.number);
      // Only the head the reviewer passed: a push after the review would make GitHub refuse the merge.
      await gh(['pr', 'merge', task.pr, '--squash', '--match-head-commit', d.sha], { asBot: true, cwd });
      log(`${task.issue}: merged ${task.pr}`);
      return finish(task);
    default:
      return reviewStuck(task, reviewCheck, `${task.pr}: ${d.why}.`);
  }
}

// A reviewer's question never goes to Linear (К4): the К1 message (or, from the third question, the reviewer's own
// proposal) goes under the PR description it reads, and the review runs again on the same head.
// Counted apart from the other agents' questions; from the third one on it is always the reviewer's own proposal, so
// a reviewer's question never stops the task.
async function reviewerQuestion(task, text, reviewCheck) {
  const asked = task.askedBy?.reviewer ?? 0;
  const step = questionStep({ report: text, asked });
  const docs = step.action === 'propose' ? [] : await sourceDocs(task);
  const full = step.action === 'propose' ? step.message : selfDecideMessage(docs);
  // The instruction and the list of sources always go into the description; when GitHub's limit leaves no room for
  // the documents' text, it goes to PR comments instead (and so may the "Документи" section of the description).
  const short = step.action === 'propose' ? step.message : `${selfDecideMessage([])}\n\nThe documents' text is in the PR comments below, for lack of room in this description.`;
  const comments = [];
  let set = null;
  const written = await editPrBody(task, (prBody) => {
    const fits = (body, message) => reviewQuestionStep({ prBody: body, message }).prBody.length <= PR_BODY_LIMIT;
    let body = prBody;
    let message = full;
    if (!fits(body, message)) {
      message = short;
      if (docs.length) comments.push(prReportBody({ issue: task.issue, report: documentsBlock(docs), title: 'Източниците за въпроса на reviewer-а' }));
    }
    if (!fits(body, message)) {
      const section = PR_DOCUMENTS_SECTION.exec(body)?.[0];
      if (section) {
        body = body.replace(section, '(The documents section is in a PR comment, for lack of room in this description.)');
        comments.push(section);
      }
    }
    if (!fits(body, message)) body = `${body.slice(0, Math.max(0, PR_BODY_LIMIT - message.length - 300))}\n\n[...]`;
    const next = reviewQuestionStep({ prBody: body, message });
    set = next.set;
    return next.prBody;
  });
  if (!written) return reviewStuck(task, reviewCheck, `runner-ът не може да запише указанието към reviewer-а в ${task.pr}.`);
  for (const body of comments) await prComment(task, body);
  ledger({ issue: task.issue, status: 'answered', kind: 'question', auto: true, role: 'reviewer', action: step.action });
  updateItem(task.issue, { ...set, askedBy: { ...(task.askedBy ?? {}), reviewer: asked + 1 }, reviewSince: new Date().toISOString() });
  log(`${task.issue}: the reviewer asked; the runner's answer is in the PR description and the review runs again`);
  return undefined;
}

// After the merge: the short summary in the task, Done (a UI task also gets the label for Yoan's morning check, К9),
// and the copy goes. Done frees the tasks it blocks.
async function finish(task) {
  ledger({ issue: task.issue, status: 'merged', pr: task.pr, branch: task.branch });
  updateItem(task.issue, null);
  // The smoke check of staging goes on in the background, outside the sessions (INV-99 К8).
  mergeFacts(task).then((m) => smokeCheck.merged(m)).catch((error) => log(`${task.issue}: smoke: ${error.message.split('\n')[0]}`));
  const entries = readLedger();
  const reviews = entries.filter((e) => e.issue === task.issue && e.status === 'review' && (!task.since || Date.parse(e.ended) >= Date.parse(task.since)));
  const summary = summaryBody({
    pr: task.pr, report: task.report, reviews, cost: taskCost(entries, task.issue, task.since),
    minutes: task.since ? minutesBetween(new Date(task.since), new Date()) : null,
  });
  const { state, addLabels } = mergedStep({ ui: Boolean(task.ui) });
  await comment(task.issue, summary);
  // Linear's own GitHub rules may move the task when they see the merge, within seconds: the runner's status comes after.
  await sleep(30 * 1000);
  await setState(task.issue, state);
  for (const name of addLabels) await addLabel(task.issue, name);
  await cleanup({ repo: repoDir(task), only: task.branch });
}

// --- The smoke check of staging after a merge into invoicely (INV-99); the rules are in smoke.mjs ---

// The test account is only on the runner's machine; the runner gives it to the e2e process, never to an agent.
const STAGING_ACCOUNT = path.join(STATE, 'staging-test.env');
const SMOKE_TIMEOUT_MS = 45 * 60 * 1000;

// What the smoke check needs of a merge: the merge commit and the merged task's Linear project.
async function mergeFacts(task) {
  const repo = task.repo ?? 'invoicely';
  if (repo !== 'invoicely') return { repo, issue: task.issue };
  const view = await gh(['pr', 'view', task.pr, '--json', 'mergeCommit'], { json: true, cwd: repoDir(task) });
  let projectId = null;
  try {
    projectId = (await linear('query($id:String!){issue(id:$id){project{id}}}', { id: task.issue }))?.issue?.project?.id ?? null;
  } catch (error) {
    log(`${task.issue}: smoke: the project is not known: ${error.message.slice(0, 200)}`);
  }
  return { repo, issue: task.issue, sha: view?.mergeCommit?.oid ?? null, projectId };
}

// The e2e process and the copy's installs get only what they need of the runner's environment: no Linear, GitHub or
// other secrets of the runner.
function smokeEnv(extra = {}) {
  const keep = ['PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'TMPDIR'];
  const env = Object.fromEntries(keep.filter((k) => process.env[k] != null).map((k) => [k, process.env[k]]));
  return { ...env, NO_COLOR: '1', FORCE_COLOR: '0', ...extra };
}

// A process without blocking the runner (the sessions go on, К8): its exit code and its stdout and stderr together.
function runCommand(cmd, args, { cwd, env, timeoutMs = SMOKE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let output = '';
    const keep = (data) => {
      output += data;
      if (output.length > 2_000_000) output = output.slice(-1_000_000);
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, output: error.message });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, output: `${output}\n${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

// The separate copy of main for smoke, .claude/worktrees/smoke (detached, so clean-up keeps it), on the commit, with
// its dependencies and Chromium. The installs run every time: they are quick when nothing changed, and a commit may
// change the lockfile or Playwright's version.
async function prepareSmokeCopy(sha) {
  const repo = config.repos.invoicely;
  const dir = path.join(repo, '.claude', 'worktrees', 'smoke');
  async function step(cmd, args, cwd, env) {
    const r = await runCommand(cmd, args, { cwd, env, timeoutMs: 15 * 60 * 1000 });
    if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.output.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`);
  }
  await step('git', ['fetch', '-q', 'origin'], repo, process.env);
  if (fs.existsSync(dir)) await step('git', ['checkout', '-q', '--force', '--detach', sha], dir, process.env);
  else await step('git', ['worktree', 'add', '-q', '--detach', dir, sha], repo, process.env);
  await step('pnpm', ['install', '--frozen-lockfile'], dir, smokeEnv());
  await step('pnpm', ['exec', 'playwright', 'install', 'chromium'], dir, smokeEnv());
  return dir;
}

// The team's issues whose title starts with "Staging smoke е червен", with their state type.
async function smokeIssues() {
  const query = 'query($team:String!,$t:String!){issues(first:100,filter:{team:{key:{eq:$team}},title:{startsWith:$t}}){nodes{identifier title state{type}}}}';
  return (await linear(query, { team: config.linearTeam, t: 'Staging smoke е червен' }))?.issues?.nodes ?? [];
}

// The fix task in the merged task's team, in its state by name, related to the merged task.
async function createSmokeIssue({ title, description, state, priority, projectId, relatedTo }) {
  const merged = (await linear('query($id:String!){issue(id:$id){id team{id states{nodes{id name}}}}}', { id: relatedTo }))?.issue;
  if (!merged) throw new Error(`Linear does not give ${relatedTo}`);
  const stateId = merged.team?.states?.nodes?.find((s) => s.name === state)?.id;
  const input = { teamId: merged.team.id, title, description, priority, ...(stateId ? { stateId } : {}), ...(projectId ? { projectId } : {}) };
  const created = (await linear('mutation($input:IssueCreateInput!){issueCreate(input:$input){issue{id identifier}}}', { input }))?.issueCreate?.issue;
  if (!created) throw new Error('Linear did not create the fix task');
  try {
    await linear('mutation($a:String!,$b:String!){issueRelationCreate(input:{issueId:$a,relatedIssueId:$b,type:related}){success}}', { a: created.id, b: merged.id });
  } catch (error) {
    log(`linear: ${created.identifier} is not related to ${relatedTo}: ${error.message.slice(0, 200)}`);
  }
  return { identifier: created.identifier };
}

// A GET of /health or /version.json; a status other than 2xx throws (Render asleep, a 502).
async function fetchStagingText(url) {
  const res = await fetch(url, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(20 * 1000) });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.text();
}

const smokeCheck = createSmokeTrigger({
  fetchText: fetchStagingText,
  sleep,
  now: () => Date.now(),
  prepareCopy: prepareSmokeCopy,
  run: (cmd, args, { cwd, env } = {}) => runCommand(cmd, args, { cwd, env: smokeEnv(env) }),
  accountFile: STAGING_ACCOUNT,
  ledger,
  log,
  smokeIssues,
  createIssue: createSmokeIssue,
  comment,
  ask: linearAsk,
});

// --- Money ---

async function budgetFor(task) {
  const start = task.budgetUsd ?? config.budgetUsd;
  const spent = taskCost(readLedger(), task.issue, task.since).sessions;
  const leftOf = (c) => Math.floor((c - spent) * 100) / 100;
  // Over the cap the runner raises it itself, up to 3 times the initial budget (К7); only above that Yoan is asked.
  // The initial budget is the task's own cap before the first raise, kept so that later raises count from it.
  const initialUsd = task.initialBudgetUsd ?? start;
  let cap = start;
  while (leftOf(cap) < 1) {
    const step = budgetStep({ budgetUsd: cap, initialUsd });
    if (step.action !== 'raise') break;
    cap = step.budgetUsd;
  }
  if (cap !== start) {
    updateItem(task.issue, { budgetUsd: cap, initialBudgetUsd: initialUsd });
    log(`${task.issue}: over its budget; the runner raises the cap to $${cap}`);
  }
  const left = leftOf(cap);
  if (left >= 1) return left;
  await askYoan(task, {
    kind: 'over_budget', role: null,
    what: `задачата стигна тавана си: сесиите ѝ са похарчили $${spent.toFixed(2)} от $${cap} (цена по API; на Max е дял от лимита).`,
    todo: `пиши тук "продължи", за да получи още $${config.budgetUsd}, или "спри". Предложение: "продължи", ако PR-ът е близо до готов.`,
    ifNot: 'задачата стои и не харчи нищо.',
  });
  throw new OverBudget();
}

class OverBudget extends Error {}

// --- Linear ---

function loadEnv() {
  const env = {};
  try {
    for (const line of fs.readFileSync(path.join(STATE, '.env'), 'utf8').split('\n')) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (match) env[match[1]] = match[2].replace(/^["']|["']$/g, '');
    }
  } catch {
    // no .env yet
  }
  return env;
}

// As the "Invoicely Agents" app when its client credentials are in .env (INV-30), so Yoan gets the notifications.
async function linear(query, variables, options) {
  const client = linearClient({ env: loadEnv(), cacheFile: path.join(STATE, 'cache', 'linear-app-token.json') });
  if (!client) return null;
  return client(query, variables, options);
}

let yoanUser;
async function yoanMention() {
  if (yoanUser === undefined) {
    try {
      yoanUser = (await linear('{viewer{name displayName url}}', {}, { asYoan: true }))?.viewer ?? null;
    } catch {
      yoanUser = null;
    }
  }
  return mention(yoanUser);
}

async function setState(issueKey, stateName) {
  const issue = (await linear('query($id:String!){issue(id:$id){id team{states{nodes{id name}}}}}', { id: issueKey }))?.issue;
  const state = issue?.team?.states?.nodes?.find((s) => s.name === stateName);
  if (state) await linear('mutation($id:String!,$s:String!){issueUpdate(id:$id,input:{stateId:$s}){success}}', { id: issue.id, s: state.id });
}

// Every comment of the runner in Linear is at most 800 characters (INV-96 К11): the rest is in the PR.
async function comment(issueKey, body) {
  if (body.length > LINEAR_COMMENT_LIMIT) log(`linear: the comment on ${issueKey} is cut to ${LINEAR_COMMENT_LIMIT} characters`);
  try {
    const issue = (await linear('query($id:String!){issue(id:$id){id}}', { id: issueKey }))?.issue;
    if (issue) await linear('mutation($id:String!,$b:String!){commentCreate(input:{issueId:$id,body:$b}){success}}', { id: issue.id, b: linearText(body) });
  } catch (error) {
    log(`linear: ${error.message.slice(0, 300)}`);
  }
}

// A label on the task, made in its team when it does not exist yet.
async function addLabel(issueKey, name) {
  try {
    const issue = (await linear('query($id:String!){issue(id:$id){id team{id}}}', { id: issueKey }))?.issue;
    if (!issue) return;
    const found = (await linear('query($n:String!){issueLabels(first:20,filter:{name:{eq:$n}}){nodes{id team{id}}}}', { n: name }))?.issueLabels?.nodes ?? [];
    let label = found.find((l) => !l.team || l.team.id === issue.team.id);
    if (!label) label = (await linear('mutation($n:String!,$t:String!){issueLabelCreate(input:{name:$n,teamId:$t}){issueLabel{id}}}', { n: name, t: issue.team.id }))?.issueLabelCreate?.issueLabel;
    if (label) await linear('mutation($id:String!,$l:String!){issueAddLabel(id:$id,labelId:$l){success}}', { id: issue.id, l: label.id });
  } catch (error) {
    log(`linear: ${error.message.slice(0, 300)}`);
  }
}

// A short question that mentions Yoan (a notification on his phone) and moves the task to "Чака Йоан": at most 5
// lines (blockBody), with the PR link; details go to the PR and the runner's log, not to Linear (INV-96).
// The task leaves the queue; the ledger keeps it as it was, so his answer puts it back where it stopped.
// An agent's БЛОК comes with its own body (questionStep).
async function askYoan(task, { kind, role, what, todo, ifNot, details = '', body: questionComment = null }) {
  // The queue item is fresher than the copy a step holds (session ids are written there as they start).
  const snapshot = { ...task, ...readQueue().find((t) => t.issue === task.issue) };
  delete snapshot.waitUntil;
  delete snapshot.resumeNow;
  ledger({ issue: task.issue, status: 'needs_answer', kind, role, pr: task.pr ?? null, task: snapshot });
  updateItem(task.issue, null);
  log(`${task.issue}: waits for Yoan (${kind})${details ? `:\n${details}` : ''}`);
  if (details && task.pr) await prComment(task, prReportBody({ issue: task.issue, report: details, title: 'Подробности към въпроса в Linear' }));
  const who = await yoanMention();
  const body = questionComment ?? blockBody({ mention: who, head: 'Чака', question: what, propose: todo, noAnswer: ifNot, pr: task.pr ?? '' });
  try {
    await setState(task.issue, 'Чака Йоан');
  } catch (error) {
    log(`linear: ${error.message.slice(0, 300)}`);
  }
  await comment(task.issue, body);
}

// `factory linear ask`: a question that mentions Yoan on a task outside the queue, which goes to "Чака Йоан". The
// smoke check asks this way on the merged task when its deploy does not come (INV-99 К5).
async function linearAsk(issueKey, body) {
  const who = await yoanMention();
  try {
    await setState(issueKey, 'Чака Йоан');
  } catch (error) {
    log(`linear: ${error.message.slice(0, 300)}`);
  }
  await comment(issueKey, `${who ? `${who} ` : ''}${body}`);
}

// A task without criteria never entered the queue, so the ledger keeps no step for it: Yoan's fix is to add the
// criteria and move it back to Ready, where it starts as a new task.
async function askNoCriteria(issue, what) {
  ledger({ issue, status: 'needs_answer', kind: 'no_criteria' });
  log(`${issue}: no acceptance criteria; waits for Yoan`);
  const who = await yoanMention();
  try {
    await setState(issue, 'Чака Йоан');
  } catch (error) {
    log(`linear: ${error.message.slice(0, 300)}`);
  }
  await comment(issue, `${who ? `${who} ` : ''}**Чака:** ${what}\n\n**Какво да направиш:** добави раздел "Как проверявам" с поне една проверка и върни задачата в Ready.\n\n**Ако не отговориш:** задачата стои, сесия не се пуска.`);
}

// A task with both role labels never entered the queue either (INV-103 К3): Yoan splits it or drops a label and moves
// it back to Ready.
async function askRoleSplit(issue, body) {
  ledger({ issue, status: 'needs_answer', kind: 'role_split' });
  log(`${issue}: both frontend and backend; waits for Yoan`);
  const who = await yoanMention();
  try {
    await setState(issue, 'Чака Йоан');
  } catch (error) {
    log(`linear: ${error.message.slice(0, 300)}`);
  }
  await comment(issue, `${who ? `${who} ` : ''}${body}`);
}

// A new start never reuses a branch or a copy of an earlier run (a closed PR, a task started over): -2, -3, ...
function freeBranch(task) {
  const repo = config.repos[task.repo];
  const taken = (branch) => fs.existsSync(path.join(repo, '.claude', 'worktrees', branch))
    || git(repo, ['branch', '--list', branch]) !== ''
    || git(repo, ['ls-remote', '--heads', 'origin', branch]) !== '';
  let branch = task.branch;
  for (let n = 2; taken(branch); n += 1) branch = `${task.branch}-${n}`;
  return branch;
}

const ISSUE_FIELDS = 'id identifier title description branchName state{name type} labels{nodes{name}} inverseRelations{nodes{type issue{identifier state{type}}}}';

// One page of 50 of the team's issues in a state, as allPages reads them (INV-186 К7); null without Linear.
function issuesPage(state, fields) {
  const query = `query($team:String!,$after:String){issues(first:50,after:$after,filter:{team:{key:{eq:$team}},state:{name:{eq:"${state}"}}}){nodes{${fields}} pageInfo{hasNextPage endCursor}}}`;
  return (after) => linear(query, { team: config.linearTeam, after }).then((data) => data?.issues ?? null);
}

// Tasks Yoan moved to Ready go into the queue; a task blocked by an open one stays in Ready until it is free.
async function takeReady(readyIssues) {
  const known = new Set([...readQueue().map((t) => t.issue), ...activeLocks()]);
  const { add, wait } = planFromReady(readyIssues, known);
  const entries = readLedger();
  for (const { text, ...task } of add) {
    if (!config.repos[task.repo] || !fs.existsSync(config.repos[task.repo])) {
      logOnce(`repo:${task.issue}`, `linear: ${task.issue} is for ${task.repo}, which is not on this Mac`);
      continue;
    }
    // Both frontend and backend: no session, the task goes back to Yoan with a short comment (INV-103 К3).
    const roleCheck = roleGate(task.role);
    if (roleCheck.action === 'stop') {
      await askRoleSplit(task.issue, roleCheck.comment);
      continue;
    }
    // A task Yoan stopped (Backlog, Canceled) and put back in Ready goes on where it stopped, if its copy is still on
    // disk and its PR, if any, is open (INV-73); otherwise it starts over below, as a new task.
    const last = [...entries].reverse().find((e) => e.issue === task.issue && ['stopped', 'merged', 'closed'].includes(e.status));
    let plan = null;
    if (last?.status === 'stopped' && last.task) {
      let prState = null;
      if (last.task.pr) {
        try {
          prState = (await gh(['pr', 'view', last.task.pr, '--json', 'state'], { json: true, cwd: repoDir(last.task) })).state;
        } catch (error) {
          logOnce(`pr:${task.issue}`, `linear: ${task.issue} stays in Ready, its PR state is unknown: ${error.message.split('\n')[0]}`);
          continue;
        }
      }
      plan = stoppedTaskPlan({ stopped: last.task, copyExists: fs.existsSync(copyPath(last.task)), prState });
    }
    if (plan === 'resume') {
      writeQueue([...readQueue(), { ...last.task, role: task.role, ...(['tests', 'tests-fix', 'tests-conflict', 'code', 'fix'].includes(last.task.stage) ? { message: last.task.message ?? CONTINUE } : {}) }]);
      await setState(task.issue, last.task.stage === 'review' ? 'In Review' : 'In Progress');
      log(`linear: ${task.issue} goes on at ${last.task.stage}`);
      continue;
    }
    if (plan === 'restart') log(`linear: ${task.issue} starts over: its copy is gone or its PR is not open`);
    // No acceptance criteria, no session (INV-71): the task goes to Yoan and starts over when he puts it back in Ready.
    const gate = sessionGate({ text });
    if (gate.action === 'ask') {
      await askNoCriteria(task.issue, gate.what);
      continue;
    }
    const brief = path.join(STATE, 'briefs', `${task.issue}.md`);
    fs.writeFileSync(brief, text);
    const branch = freeBranch(task);
    writeQueue([...readQueue(), newQueueEntry(task, { branch, brief, since: new Date().toISOString() })]);
    await setState(task.issue, 'In Progress');
    log(`linear: queued ${task.issue} (${task.repo}${task.ui ? ', UI' : ''}) on ${branch}`);
  }
  for (const { issue, why } of wait) logOnce(`wait:${issue}:${why}`, `linear: ${issue} stays in Ready (${why})`);
}

// Yoan's answer in Linear puts the task back where it stopped, first in the queue (INV-186 К8).
let yoanId;
async function takeAnswers() {
  const waiting = await allPages(issuesPage('Чака Йоан', 'identifier comments(last:30){nodes{body createdAt user{id}}}'));
  if (!waiting.length) return;
  yoanId ??= (await linear('{viewer{id}}', {}, { asYoan: true }))?.viewer?.id;
  const entries = readLedger();
  for (const issue of waiting) {
    if (readQueue().some((t) => t.issue === issue.identifier)) continue;
    const last = [...entries].reverse().find((e) => e.issue === issue.identifier && ['needs_answer', 'answered', 'merged', 'stopped'].includes(e.status));
    if (last?.status !== 'needs_answer' || !last.task || last.kind === 'ui_check') continue;
    const answer = answerAfter(issue.comments.nodes, yoanId, last.ended);
    if (!answer) continue;
    ledger({ issue: issue.identifier, status: 'answered', kind: last.kind });
    const item = resumeAfterAnswer(last, answer);
    if (!item) {
      ledger({ issue: issue.identifier, status: 'stopped', why: 'Yoan took it over or stopped it' });
      log(`linear: ${issue.identifier}: Yoan takes it over or stops it`);
      continue;
    }
    if (last.kind === 'review_question') await addAnswerToPr(item, last, answer);
    writeQueue(answerFirst([...readQueue(), item], item.issue));
    await setState(issue.identifier, item.stage === 'review' ? 'In Review' : 'In Progress');
    log(`linear: ${issue.identifier} goes on with Yoan's answer (${last.kind})`);
  }
}

// Where a task goes on after Yoan's answer, by what it waited for; null when he stops it or takes it over.
function resumeAfterAnswer(last, answer) {
  const task = { ...last.task, guardRetry: undefined, conflictTries: undefined, freshConflict: undefined, testConflictTries: undefined };
  const said = `Yoan answered in Linear:\n\n${answer}`;
  if (/^(поемам|спри)[\s.!]*$/iu.test(answer.trim())) return null;
  switch (last.kind) {
    case 'over_budget': {
      const decision = budgetAnswer(answer);
      if (decision === 'stop') return null;
      return { ...task, budgetUsd: (task.budgetUsd ?? config.budgetUsd) + config.budgetUsd, ...(decision === 'continue-with-note' ? { message: `${said}\n\n${task.message ?? CONTINUE}` } : {}) };
    }
    case 'review_question':
      return { ...task, stage: 'fix', message: `The reviewer asked a question about your PR and ${said}\n\nChange the code if the answer asks for it, then end with what you changed (in Bulgarian, at most 5 lines) and RESULT: DONE. If nothing has to change, end with RESULT: DONE as well.` };
    case 'rounds':
      return { ...task, stage: 'fix', round: 0, message: `${said}\n\nFix the PR with this answer, under the same rules, and end with what you changed (in Bulgarian, at most 5 lines) and RESULT: DONE.` };
    case 'dispute':
      return { ...task, stage: 'tests-fix', message: `${task.message ?? ''}\n\n${said}\n\nThis settles the disagreement about the test. Change the test if the answer says so (RESULT: DONE), or keep it and say so for the implementer (RESULT: KEEP).`.trim() };
    case 'review_stuck':
      return { ...task, stage: 'review', reviewReruns: undefined, stuckReruns: undefined, reviewSince: new Date().toISOString() };
    default:
      return { ...task, message: `${said}\n\nContinue with this answer and finish the same instructions, ending with the RESULT line.` };
  }
}

// The reviewer reads the PR's description as its brief, so Yoan's answer goes there too.
async function addAnswerToPr(item, last, answer) {
  await addToPrBody(item, `## Отговор на Йоан на въпроса на reviewer-а\n\n${answer}`);
}

// A section at the end of the PR's description; false when GitHub refused it.
async function addToPrBody(item, section) {
  return editPrBody(item, (body) => `${body}\n\n${section}\n`);
}

// The PR's description changed by `change(body)`; false when GitHub refused it. A change that gives null edits nothing.
async function editPrBody(item, change) {
  try {
    const cwd = repoDir(item);
    const body = await gh(['pr', 'view', item.pr, '--json', 'body', '-q', '.body'], { cwd });
    const next = change(body);
    if (next == null) return true;
    const file = path.join(os.tmpdir(), `invoicely-pr-${item.issue}-answer.md`);
    fs.writeFileSync(file, next);
    try {
      await gh(['pr', 'edit', item.pr, '--body-file', file], { asBot: true, cwd });
    } finally {
      fs.rmSync(file, { force: true });
    }
    return true;
  } catch (error) {
    log(`${item.issue}: the PR description did not change: ${error.message.split('\n')[0]}`);
    return false;
  }
}

// One writer for the status of the runner's tasks (INV-50): the queue says where a task is and Linear shows it.
// Backlog or Canceled is Yoan's "stop": the task leaves the queue.
async function reconcileStatuses() {
  for (const task of readQueue()) {
    const state = (await linear('query($id:String!){issue(id:$id){state{name type}}}', { id: task.issue }))?.issue?.state;
    if (!state) continue;
    const { action, want, note } = statusAction(task, state);
    if (action === 'remove') {
      updateItem(task.issue, null);
      ledger({ issue: task.issue, branch: task.branch, status: 'stopped', state: state.name, task: { ...task, waitUntil: undefined } });
      await comment(task.issue, `**Спряно.** Задачата е в ${state.name}, затова runner-ът я извади от опашката. Върни я в Ready, за да продължи оттам, докъдето стигна.`);
      log(`linear: ${task.issue} is in ${state.name}, taken out of the queue`);
    } else if (action === 'set') {
      await setState(task.issue, want);
      if (note) await comment(task.issue, `**Вече не чака теб.** Задачата е пак в опашката на runner-а (${want}).`);
    }
  }
}

let lastSync = 0;
async function syncFromLinear() {
  if (Date.now() - lastSync < 5 * 60 * 1000) return;
  lastSync = Date.now();
  try {
    // Every page of Ready (INV-186 К7); Yoan's answers are read by runQueue on every round.
    await takeReady(await allPages(issuesPage('Ready', ISSUE_FIELDS)));
    await reconcileStatuses();
  } catch (error) {
    log(`linear sync: ${error.message.slice(0, 300)}`);
  }
}

// --- Clean-up (INV-48): copies and branches of finished tasks go; see janitor.mjs for the rules ---

async function cleanupFacts(repo, { fetch }) {
  if (fetch) git(repo, ['fetch', '-q', '--prune', 'origin']);
  const holder = path.join(repo, '.claude', 'worktrees');
  const copies = parseWorktrees(git(repo, ['worktree', 'list', '--porcelain']))
    .filter((w) => path.dirname(w.path) === holder)
    .map((w) => {
      let dirty = true;
      try {
        dirty = execFileSync('git', ['status', '--porcelain'], { cwd: w.path, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim() !== '';
      } catch {
        // a copy git cannot read is treated as holding work
      }
      let ageDays = 0;
      try {
        const st = fs.statSync(w.path);
        ageDays = (Date.now() - (st.birthtimeMs || st.ctimeMs)) / 86400000;
      } catch {
        // gone meanwhile: treated as new
      }
      return { ...w, dirty, ageDays };
    });
  const refs = (prefix) => git(repo, ['for-each-ref', prefix, '--format=%(refname:short) %(objectname)'])
    .split('\n').filter(Boolean).map((line) => { const [name, head] = line.split(' '); return { name, head }; });
  const remoteBranches = refs('refs/remotes/origin').filter((b) => b.name.startsWith('origin/') && b.name !== 'origin/HEAD')
    .map((b) => ({ name: b.name.slice('origin/'.length), head: b.head }));
  const prs = await gh(['pr', 'list', '--state', 'all', '--limit', '500', '--json', 'number,headRefName,headRefOid,baseRefName,state'], { json: true, cwd: repo });
  // The plugin's copy, the copy this runner runs from, and the main checkouts are never touched.
  const protectedPaths = [config.plugin, path.dirname(HERE), ...Object.values(config.repos)];
  return { copies, prs, localBranches: refs('refs/heads'), remoteBranches, protectedPaths, queue: readQueue().filter((t) => repoDir(t) === repo) };
}

async function cleanup({ repo, only = null, dryRun = false }) {
  let facts;
  try {
    facts = await cleanupFacts(repo, { fetch: !dryRun });
  } catch (error) {
    logOnce(`cleanup:${error.message.split('\n')[0]}`, `cleanup: ${error.message.split('\n')[0]}`);
    return null;
  }
  if (only) {
    facts.copies = facts.copies.filter((c) => c.branch === only);
    facts.localBranches = facts.localBranches.filter((b) => b.name === only);
    facts.remoteBranches = facts.remoteBranches.filter((b) => b.name === only);
  }
  const plan = planCleanup(facts);
  const done = { copies: 0, local: 0, remote: 0, logs: 0 };
  if (dryRun) return { plan, done };
  const tried = (what, fn) => {
    try {
      fn();
      return true;
    } catch (error) {
      log(`cleanup: ${what}: ${error.message.split('\n')[0]}`);
      return false;
    }
  };
  for (const c of plan.removeCopies) {
    // Moved aside and deleted in the background: the runner does not wait for node_modules to be deleted (copies.mjs).
    if (tried(c.path, () => removeCopy({ repo, copyPath: c.path, trashDir: TRASH }))) { done.copies += 1; log(`cleanup: removed ${c.path} (${c.why})`); }
  }
  for (const name of plan.deleteLocal) if (tried(name, () => git(repo, ['branch', '-D', name]))) done.local += 1;
  const slug = plan.deleteRemote.length ? repoSlug(repo) : null;
  for (const name of plan.deleteRemote) {
    try {
      await gh(['api', '-X', 'DELETE', `repos/${slug}/git/refs/heads/${name}`], { asBot: true });
      done.remote += 1;
    } catch (error) {
      log(`cleanup: origin/${name}: ${error.message.split('\n')[0]}`);
    }
  }
  if (!only) tried('worktree prune', () => git(repo, ['worktree', 'prune']));
  for (const kept of plan.report) await reportCopyKept(kept);
  if (done.copies + done.local + done.remote > 0) log(`cleanup ${path.basename(repo)}: ${cleanupSummary(plan, done)}`);
  return { plan, done };
}

// A copy whose PR is over but that holds unsaved work stays; Yoan is told once, in the task.
async function reportCopyKept(kept) {
  const stateFile = path.join(STATE, 'cleanup.json');
  const state = readJson(stateFile, {});
  if ((state.told ?? []).includes(kept.path)) return;
  const issue = /^inv-(\d+)/i.exec(kept.branch)?.[1];
  log(`cleanup: kept ${kept.path}: ${kept.why}`);
  if (issue) await comment(`INV-${issue}`, `**Копието остава на диска:** \`${kept.path}\`. ${kept.bg ?? kept.why}. Нищо не се губи; копието се маха, щом работата в него бъде записана или вече не трябва.`);
  state.told = [...(state.told ?? []).slice(-50), kept.path];
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

// Once a day, when no session runs: every repo's finished copies and branches, and logs older than 30 days.
async function maybeCleanup() {
  const stateFile = path.join(STATE, 'cleanup.json');
  const today = new Date().toLocaleDateString('sv-SE');
  if (readJson(stateFile, {}).lastRun === today || activeLocks().length > 0) return;
  const texts = [];
  for (const repo of Object.values(config.repos)) {
    if (!fs.existsSync(repo)) continue;
    const result = await cleanup({ repo });
    if (!result) return; // GitHub or git failed: tried again next round
    texts.push(`${path.basename(repo)}: ${cleanupSummary(result.plan, result.done)}`);
  }
  const logsDir = path.join(STATE, 'logs');
  const files = fs.readdirSync(logsDir).map((name) => ({ name, mtimeMs: fs.statSync(path.join(logsDir, name)).mtimeMs }));
  for (const name of oldLogs(files, new Date())) fs.rmSync(path.join(logsDir, name), { force: true });
  const state = readJson(stateFile, {});
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, lastRun: today, summary: { day: today, text: texts.join(' ') } }, null, 2));
}

// Before each round: the main checkout follows origin/main, so that merged changes to the runner and the agents take
// effect. When the runner's own code changed, a runner under launchd exits and launchd starts the new code.
function updateRunnerCode() {
  if (!RUNS_FROM_REPO || !startCommit || restartSince != null) return;
  try {
    const branch = git(AGENTS_REPO, ['symbolic-ref', '--short', 'HEAD']);
    const dirty = git(AGENTS_REPO, ['status', '--porcelain', '--untracked-files=no']) !== '';
    if (branch !== 'main' || dirty) {
      logOnce(`repo:${branch}:${dirty}`, `the main checkout is ${dirty ? 'changed' : `on ${branch}`}; it is not updated until it is clean main again`);
      return;
    }
    git(AGENTS_REPO, ['fetch', '-q', 'origin']);
    git(AGENTS_REPO, ['merge', '-q', '--ff-only', 'origin/main']);
    if (git(AGENTS_REPO, ['diff', '--name-only', startCommit, 'HEAD', '--', 'factory/', 'hooks/lib/']) === '') return;
    if (process.env.INVOICELY_SERVICE === '1') {
      // Sessions in progress get up to 5 minutes to finish: runQueue starts no new one meanwhile (INV-186 К5).
      restartSince = Date.now();
      return;
    }
    logOnce(`code:${git(AGENTS_REPO, ['rev-parse', 'HEAD'])}`, 'the runner code changed in main; restart the runner to use it');
  } catch (error) {
    logOnce(`update:${error.message.split('\n')[0]}`, `update: ${error.message.split('\n')[0]}`);
  }
}

// --- The loop ---

// The Max limit is shared by every session: once one hits it, no new session starts before the reset.
let limitUntil = 0;
// Up to maxSessions steps run at once, each on a different task (INV-97): the task id and when its step started.
const running = new Map();
// A step that could not even start is tried again after this time (ms), without holding a session.
const retryAfter = new Map();
// When the runner saw its code change in main (ms), or null: no new step starts, and the runner exits once none runs
// or after RESTART_WAIT_MS (INV-186 К5).
let restartSince = null;
// Wakes runQueue's wait when a step ends, so that the next task takes its place at once (К1). A step that ends while
// runQueue is busy elsewhere makes its next wait end at once.
let woken = false;
let endNap = null;

function wake() {
  if (endNap) endNap();
  else woken = true;
}

function nap(ms) {
  if (woken) {
    woken = false;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => endNap(), ms);
    endNap = () => {
      clearTimeout(timer);
      endNap = null;
      resolve();
    };
  });
}

async function runStep(task) {
  const unlock = lock(task.issue);
  try {
    if (['tests', 'tests-fix', 'tests-conflict'].includes(task.stage)) await stepTests(task);
    else if (task.stage === 'publish') await publish(task);
    else if (task.stage === 'design') await stepDesign(task);
    else await stepCode(task);
    updateItem(task.issue, { startFailures: undefined });
  } finally {
    unlock();
  }
}

// A step that failed before its end. One that could not even start (no network after the Mac wakes, GitHub down)
// keeps its place and is tried again in 5 minutes; after 6 failed starts in a row Yoan is asked.
async function stepFailed(task, error) {
  if (error instanceof OverBudget) return;
  const failures = (task.startFailures ?? 0) + 1;
  log(`${task.issue}: could not run (${failures}/6): ${error.message.split('\n')[0]}`);
  if (failures < 6) {
    updateItem(task.issue, { startFailures: failures });
    retryAfter.set(task.issue, Date.now() + 5 * 60 * 1000);
    return;
  }
  updateItem(task.issue, { startFailures: undefined });
  await askYoan(task, {
    kind: 'error', role: null, what: 'runner-ът не може да пусне стъпката 6 пъти подред.',
    todo: 'виж грешката по-долу и пиши тук "опитай пак", когато е наред. Предложение: "опитай пак".', ifNot: 'задачата стои.',
    details: error.message.slice(0, 1500),
  });
}

// One step in the background: it holds its task's place in `running` until it ends, then wakes runQueue.
function startStep(task) {
  running.set(task.issue, { since: new Date().toISOString() });
  retryAfter.delete(task.issue);
  runStep(task)
    .catch((error) => stepFailed(task, error))
    .catch((error) => log(`${task.issue}: ${error.message.split('\n')[0]}`))
    .finally(() => {
      running.delete(task.issue);
      wake();
    });
}

// The steps that may start now: up to maxSessions at once, one per task, none while the Claude limit holds (К1-К4).
// Tasks whose question the runner answered itself come first (resumeNow).
function nextBatch(queue, onlyUrgent = false) {
  const now = Date.now();
  const ready = queue.filter((t) => !(retryAfter.get(t.issue) > now));
  const options = { now: new Date(now), running: new Set([...running.keys(), ...activeLocks()]), max: maxSessionsOf(config), limitUntil };
  const urgent = runnableBatch(ready.filter((t) => t.resumeNow), options);
  if (onlyUrgent) return urgent;
  const rest = runnableBatch(ready, { ...options, running: new Set([...options.running, ...urgent.map((t) => t.issue)]) });
  return [...urgent, ...rest];
}

// The restart for new code (INV-186 К5, К6): the sessions still running after 5 minutes are stopped, and their queue
// items resume the same session with CONTINUE after the restart, at the same step. A step whose claude has not started
// keeps its message for the next try.
function restartNow(step) {
  if (step.stop) {
    const copies = new Set(sessionChildren.values());
    writeQueue(readQueue().map((t) => (running.has(t.issue) && copies.has(copyPath(t)) ? interruptedItem(t, CONTINUE) : t)));
    for (const child of sessionChildren.keys()) child.kill('SIGTERM');
    log(step.line);
  }
  log('the runner code changed in main; exiting so that launchd starts the new code');
  process.exit(0);
}

async function runQueue() {
  log(`the runner starts; up to ${maxSessionsOf(config)} sessions at once`);
  try {
    emptyTrash(TRASH);
  } catch (error) {
    log(`cleanup: the trash was not emptied: ${error.message.split('\n')[0]}`);
  }
  for (;;) {
    // Yoan's answers on every round, whatever runs: an answered task goes first in the queue (INV-186 К8).
    try {
      await takeAnswers();
    } catch (error) {
      log(`linear answers: ${error.message.slice(0, 300)}`);
    }
    const restart = restartStep({ wantedSince: restartSince, now: Date.now(), running: running.size });
    if (restart.action === 'restart') restartNow(restart);
    if (restart.action === 'drain') {
      const left = RESTART_WAIT_MS - (Date.now() - restartSince);
      logOnce(`restart:${running.size}`, `the runner code changed in main; it restarts when the ${sessionsLine(running.size)} end, at most in ${Math.ceil(left / 60000)} min`);
      await nap(Math.max(1000, Math.min(left, ANSWER_POLL_MS)));
      continue;
    }
    if (fs.existsSync(PAUSED)) {
      logOnce(`paused:${fs.statSync(PAUSED).mtimeMs}`, 'paused: no new sessions, merges or clean-up until `factory resume`');
      await nap(60 * 1000);
      continue;
    }
    // A session whose question the runner answered itself goes on at once, before Linear, reviews or clean-up (К1).
    if (nextBatch(readQueue(), true).length === 0) {
      updateRunnerCode();
      if (restartSince != null) continue;
      try {
        await maybeSyncKnowledge();
      } catch (error) {
        log(`knowledge: not refreshed: ${error.message.slice(0, 200)}`);
      }
      await syncFromLinear();
      await processReviews();
      await maybeCleanup();
    }
    const queue = readQueue();
    const batch = nextBatch(queue);
    for (const task of batch) startStep(task);
    if (batch.length) log(sessionsLine(running.size));
    // At most ANSWER_POLL_MS, so that an answer is read within a minute (К8).
    await nap(ANSWER_POLL_MS);
  }
}

// --- The service and the CLI ---

// The runner as a launchd service: starts at login, starts again when it stops (a crash, or new code in main).
const LABEL = 'com.invoicely.runner';
function service(sub) {
  const plistFile = path.join(HOME, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const domain = `gui/${process.getuid()}`;
  if (sub === 'install') {
    if (!RUNS_FROM_REPO) return console.log(`install the service from the main checkout: node ${path.join(AGENTS_REPO, 'factory', 'factory.mjs')} service install`);
    const nodeBin = config.nodeBin || path.dirname(process.execPath);
    fs.mkdirSync(path.dirname(plistFile), { recursive: true });
    fs.writeFileSync(plistFile, servicePlist({
      label: LABEL, node: path.join(nodeBin, 'node'), script: path.join(AGENTS_REPO, 'factory', 'factory.mjs'), cwd: AGENTS_REPO,
      logFile: path.join(STATE, 'logs', 'runner.log'), pathEnv: `${nodeBin}:${path.join(HOME, '.local', 'bin')}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`, home: HOME,
    }));
    execFileSync('launchctl', ['bootstrap', domain, plistFile], { stdio: 'inherit' });
    return console.log(`installed ${plistFile}; the runner runs as ${LABEL}`);
  }
  if (sub === 'uninstall') {
    try {
      execFileSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'inherit' });
    } catch {
      // not loaded
    }
    fs.rmSync(plistFile, { force: true });
    return console.log(`uninstalled ${LABEL}`);
  }
  try {
    const out = execFileSync('launchctl', ['print', `${domain}/${LABEL}`], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    return console.log(out.split('\n').filter((l) => /state =|pid =|last exit code/.test(l)).map((l) => l.trim()).join('\n'));
  } catch {
    return console.log(`${LABEL} is not loaded (factory service install, or launchctl bootstrap gui/$(id -u) ${plistFile})`);
  }
}

async function main() {
  // An agent must not drive the runner (its queue, Linear as the app, the service): the runner marks every agent
  // session and refuses to run inside one.
  if (process.env.INVOICELY_AGENT_SESSION === '1') {
    process.stderr.write('factory: not available inside an agent session\n');
    process.exit(1);
  }
  const [command, sub, ...rest] = process.argv.slice(2);
  if (command === 'queue' && sub === 'run') return runQueue();
  if (command === 'pause') {
    fs.writeFileSync(PAUSED, `${new Date().toISOString()}\n`);
    console.log('paused: the runner finishes the sessions that run now and then starts nothing until `factory resume`');
    if (sub === '--wait' || rest.includes('--wait')) {
      while (activeLocks().length > 0) {
        console.log(`waiting for ${activeLocks().join(', ')} to finish`);
        await sleep(60 * 1000);
      }
      console.log('no session runs');
    }
    return undefined;
  }
  if (command === 'resume') {
    fs.rmSync(PAUSED, { force: true });
    return console.log('resumed');
  }
  if (command === 'requeue') {
    const last = [...readLedger()].reverse().find((e) => e.issue === sub && e.task);
    if (!sub || !last) return console.log(`usage: factory requeue <INV-xx> [--message <text>]; ${sub ?? '?'} has no saved step in the ledger`);
    if (readQueue().some((t) => t.issue === sub)) return console.log(`${sub} is already in the queue`);
    const at = rest.indexOf('--message');
    const item = resumeAfterAnswer(last, at >= 0 ? rest[at + 1] : 'опитай пак') ?? last.task;
    writeQueue([item, ...readQueue()]);
    return log(`requeued ${sub} at ${item.stage}`);
  }
  if (command === 'knowledge') {
    // `factory knowledge`: refresh the Linear documents in the knowledge folder now.
    if (!knowledgeDir()) {
      console.log(`no knowledge folder at ${config.knowledgeDir}`);
      return undefined;
    }
    console.log(`${await maybeSyncKnowledge(true)} Linear documents written to ${knowledgeDir()}`);
    return undefined;
  }
  if (command === 'service') return service(sub);
  // Claude in an interactive session writes in Linear as the app, not as Yoan (INV-50).
  if (command === 'linear') {
    const [issueKey, ...more] = rest;
    const at = more.indexOf('--body-file');
    const body = at >= 0 ? fs.readFileSync(more[at + 1], 'utf8').trim() : null;
    if (!issueKey || !['ask', 'comment', 'state'].includes(sub)) return console.log('usage: factory linear ask|comment <INV-xx> --body-file <file> | factory linear state <INV-xx> <state>');
    if (sub === 'state') {
      await setState(issueKey, more.join(' '));
      return console.log(`${issueKey}: ${more.join(' ')}`);
    }
    if (!body) return console.log('--body-file <file> is needed');
    if (sub === 'ask' && readQueue().some((t) => t.issue === issueKey)) {
      return console.log(`${issueKey} is in the runner's queue, so its status is the runner's: write a note with \`factory linear comment\``);
    }
    if (body.length > LINEAR_COMMENT_LIMIT) console.log(`the body has ${body.length} characters; Linear gets the first ${LINEAR_COMMENT_LIMIT} (INV-96): put the rest in GitHub and link it`);
    if (sub === 'ask') {
      await linearAsk(issueKey, body);
    } else {
      await comment(issueKey, body);
    }
    return console.log(`${issueKey}: ${sub} posted as the app`);
  }
  if (command === 'clean') {
    const dryRun = sub === '--dry-run' || rest.includes('--dry-run');
    for (const repo of Object.values(config.repos).filter((r) => fs.existsSync(r))) {
      const result = await cleanup({ repo, dryRun });
      if (!result) continue;
      const { plan } = result;
      for (const c of plan.removeCopies) console.log(`${dryRun ? 'would remove' : 'removed'} copy ${c.path} (${c.why})`);
      for (const c of plan.keepCopies) console.log(`keep copy ${c.path}: ${c.why}`);
      if (plan.deleteLocal.length) console.log(`${dryRun ? 'would delete' : 'deleted'} local branches in ${path.basename(repo)}: ${plan.deleteLocal.join(', ')}`);
      if (plan.deleteRemote.length) console.log(`${dryRun ? 'would delete' : 'deleted'} branches on GitHub in ${path.basename(repo)}: ${plan.deleteRemote.join(', ')}`);
    }
    return undefined;
  }
  if (command === 'status') {
    const entries = readLedger();
    console.log(fs.existsSync(PAUSED) ? 'paused' : 'running (if the service is loaded: factory service status)');
    // Every session in progress: its task, its role and how long it has run (К5).
    const sessions = activeLockInfos().filter((info) => info.role && info.startedAt);
    console.log(`sessions: ${sessions.length} of up to ${maxSessionsOf(config)}`);
    for (const line of statusLines(sessions)) console.log(`  ${line}`);
    const waits = entries.filter((e) => e.status === 'limit_wait');
    if (waits.length) console.log(`limit waits: ${waits.length}, the last until ${waits.at(-1).until} with ${waits.at(-1).running} running`);
    console.log('queue:');
    for (const t of readQueue()) {
      const cost = taskCost(entries, t.issue, t.since);
      console.log(`  ${t.issue} ${t.repo} ${t.stage}${t.round ? ` round ${t.round}` : ''}${t.waitUntil ? ` waits until ${t.waitUntil}` : ''} $${cost.total.toFixed(2)} ${t.pr ?? ''}`);
    }
    console.log('locks:', activeLocks().join(', ') || 'none');
    const app = appSettings(STATE);
    console.log('github:', app ? `${app.slug}[bot]` : 'Yoan (no GitHub App in config.json)');
    const costs = entryCosts(entries);
    console.log('last runs:');
    entries.forEach((r, i) => {
      if (i < entries.length - 10) return;
      console.log(`  ${r.ended} ${r.issue} ${r.role ?? ''} ${r.status}${r.verdict ? ` ${r.verdict}` : ''}${r.minutes == null ? '' : ` ${r.minutes}min`} $${costs[i].toFixed(2)} ${r.pr ?? ''}`);
    });
    return undefined;
  }
  console.log('usage: factory queue run | factory status | factory pause [--wait] | factory resume | factory requeue <INV-xx> [--message <text>] | factory clean [--dry-run] | factory linear ask|comment|state ... | factory service install|uninstall|status');
  return undefined;
}

main().catch((error) => {
  log(`error: ${error.message}`);
  process.exit(1);
});
