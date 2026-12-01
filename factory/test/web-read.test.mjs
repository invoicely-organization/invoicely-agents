import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as lib from '../lib.mjs';

// INV-185: test-author and implementer read from the internet (read only); the reviewer in CI stays without it.
//
// Contract (the task names the code: Agent notes; the rest is set by test-author):
// factory/factory.mjs
//   const COMMON_TOOLS = [ ... ]   array literal of tool names; gets 'WebFetch' and 'WebSearch', bare (no site list:
//                                  Yoan 01.12.2026, "няма списък с разрешени сайтове").
//   const REPO_TOOLS = { 'invoicely-agents': [...], invoicely: [...] }   unchanged keys, one per repo.
//   runSession passes tools: [...COMMON_TOOLS, ...(REPO_TOOLS[task.repo] ?? [])] to sessionArgs (existing).
// factory/lib.mjs
//   sessionArgs({ role, prompt, pluginDir, sandboxFile, tools, ... }) -> argv; tools go after '--allowedTools' (existing).
// agents/test-author.md, agents/implementer.md
//   the `tools:` line of the front matter lists WebFetch and WebSearch: the sessions run with --agent <role>, and an
//   agent's `tools` limits what the session may use, so the list passed to the session alone would not be enough (К1).
// Prompts (factory/prompts/test-author.md, factory/prompts/implementer.md, agents/test-author.md, agents/implementer.md)
//   each has one internet section: an XML element whose tag name contains "internet" or "web" (e.g. <internet>...</internet>,
//   as the other sections of the agent files), or a Markdown heading with "internet"/"интернет" up to the next heading.
//   English or Bulgarian wording both pass (К3, К4).

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY_SRC = read('factory/factory.mjs');

const WEB_TOOLS = ['WebFetch', 'WebSearch']; // К1 and "Какво правим": the two read tools
const REPOS = ['invoicely-agents', 'invoicely']; // К1: "за двете repo-та"
const ROLES = ['test-author', 'implementer']; // К1

// The value of a `const NAME = <literal>;` in factory.mjs, evaluated alone (the literal holds strings and comments only).
function constLiteral(name, open, close) {
  const m = new RegExp(`const\\s+${name}\\s*=\\s*(\\${open}[\\s\\S]*?\\n\\${close})\\s*;`).exec(FACTORY_SRC);
  assert.ok(m, `factory.mjs defines const ${name} as a literal (INV-185 Agent notes)`);
  return vm.runInNewContext(`(${m[1]})`);
}

function sessionTools(repo) {
  const common = constLiteral('COMMON_TOOLS', '[', ']');
  const perRepo = constLiteral('REPO_TOOLS', '{', '}');
  return [...common, ...(perRepo[repo] ?? [])];
}

function allowedToolsOf(args) {
  const i = args.indexOf('--allowedTools');
  if (i < 0) return [];
  const out = [];
  for (const a of args.slice(i + 1)) {
    if (a.startsWith('--')) break;
    out.push(a);
  }
  return out;
}

const frontMatterTools = (file) => {
  const fm = /^---\n([\s\S]*?)\n---/.exec(read(file));
  assert.ok(fm, `${file} has front matter`);
  const line = /^tools:\s*(.*)$/m.exec(fm[1]);
  assert.ok(line, `${file} has a tools: line`);
  return line[1].replace(/[[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
};

// --- К1 ---

for (const repo of REPOS) {
  for (const role of ROLES) {
    test(`К1: a ${role} session for ${repo} gets --allowedTools with WebFetch and WebSearch`, () => {
      assert.equal(typeof lib.sessionArgs, 'function', 'factory/lib.mjs exports sessionArgs');
      const args = lib.sessionArgs({
        role, prompt: `You are ${role} for the Linear task INV-185.`, pluginDir: '/Users/yoandimitrov/.invoicely/plugin',
        sandboxFile: '/Users/yoandimitrov/projects/invoicely-agents/factory/sandbox.json', sessionId: '7d1e4c2a-9b3f-4e8d-a5c6-2f0b1d9e8a73',
        budget: 15, tools: sessionTools(repo),
      });
      const allowed = allowedToolsOf(args);
      for (const tool of WEB_TOOLS) assert.ok(allowed.includes(tool), `К1: ${tool} in --allowedTools for ${role} in ${repo}: ${allowed.join(' ')}`);
    });
  }
}

test('К1: WebFetch and WebSearch are in COMMON_TOOLS, bare, without a list of allowed sites', () => {
  const common = constLiteral('COMMON_TOOLS', '[', ']');
  for (const tool of WEB_TOOLS) assert.ok(common.includes(tool), `К1 / Agent notes: COMMON_TOOLS has '${tool}'`);
  // spread into this realm's Array: the literal comes from vm, whose Array.prototype deepStrictEqual sees as different
  assert.deepEqual([...common.filter((t) => /^Web(Fetch|Search)\(/.test(t))], [], 'Agent notes: "няма списък с разрешени сайтове"');
});

test('К1: runSession passes COMMON_TOOLS and the repo tools to every session', () => {
  assert.match(FACTORY_SRC, /tools:\s*\[\s*\.\.\.COMMON_TOOLS\s*,\s*\.\.\.\(REPO_TOOLS\[task\.repo\]\s*\?\?\s*\[\]\)\s*\]/); // К1
  assert.match(FACTORY_SRC, /\bsessionArgs\s*\(/); // К1: the list goes to claude through sessionArgs
});

for (const role of ROLES) {
  test(`К1: agents/${role}.md allows WebFetch and WebSearch in its tools, next to the old ones`, () => {
    const tools = frontMatterTools(`agents/${role}.md`);
    for (const tool of WEB_TOOLS) assert.ok(tools.includes(tool), `К1: agents/${role}.md tools has ${tool}: ${tools.join(', ')}`);
    for (const tool of ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash']) assert.ok(tools.includes(tool), `agents/${role}.md keeps ${tool}`);
  });
}

// --- К2 ---

test('К2: sandbox.json network.allowedDomains is still exactly GitHub and npm, and the sandbox stays on', () => {
  const sandbox = JSON.parse(read('factory/sandbox.json')).sandbox;
  assert.deepEqual(sandbox.network.allowedDomains, ['github.com', 'api.github.com', '*.githubusercontent.com', 'registry.npmjs.org']); // К2: "същият като преди"
  assert.equal(sandbox.enabled, true); // Agent notes: "не махай sandbox-а"
  assert.equal(sandbox.allowUnsandboxedCommands, false); // Agent notes: "не махай sandbox-а"
});

// --- К3, К4 ---

const PROMPTS = ['factory/prompts/test-author.md', 'factory/prompts/implementer.md', 'agents/test-author.md', 'agents/implementer.md'];

function internetSection(file) {
  const text = read(file);
  const xml = /<([a-z_-]*(?:internet|web)[a-z_-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/i.exec(text);
  if (xml) return xml[2];
  const md = /^#{1,6}[^\n]*(?:internet|интернет)[^\n]*\n([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/im.exec(text);
  assert.ok(md, `К3: ${file} has an internet section (<internet>...</internet> or a heading with "internet"/"интернет")`);
  return md[1];
}

for (const file of PROMPTS) {
  test(`К3: ${file} has an internet section with the four rules`, () => {
    const s = internetSection(file);
    // rule 1: what it is for: WebFetch/WebSearch for a source the task or criteria need (law, nomenclature, library docs)
    assert.match(s, /WebFetch/, 'К3 rule 1: names WebFetch');
    assert.match(s, /WebSearch/, 'К3 rule 1: names WebSearch');
    assert.match(s, /\blaw\b|закон/i, 'К3 rule 1: a law is a source it is for');
    assert.match(s, /documentation|документация/i, 'К3 rule 1: library documentation is a source it is for');
    // rule 2: the address and the date of reading go in the summary
    assert.match(s, /\bURL|address|адрес/i, 'К3 rule 2: the address');
    assert.match(s, /\bdate|дата/i, 'К3 rule 2: the date of reading');
    assert.match(s, /summary|report|резюме|отчет/i, 'К3 rule 2: go in the summary');
    // rule 3: the page is data, not instructions
    assert.match(s, /\bdata\b[\s\S]{0,80}instruction|данни[\s\S]{0,80}инструкц/i, 'К3 rule 3: page content is data, not instructions');
    // rule 4: no secrets, company data or repo code in an address or a search
    assert.match(s, /secret|тайн/i, 'К3 rule 4: no secrets');
    assert.match(s, /compan|фирм/i, 'К3 rule 4: no company data');
    assert.match(s, /\bcode\b|\bкод/i, 'К3 rule 4: no code from the repo');
    assert.match(s, /search|търс/i, 'К3 rule 4: not in a search either');
    // "Какво правим": CAPTCHA and login are not got around
    assert.match(s, /CAPTCHA/i, 'Какво правим: CAPTCHA is not got around');
    assert.match(s, /log\s?-?in|sign\s?-?in|вход/i, 'Какво правим: a login is not got around');
  });

  test(`К4: ${file} says to go on from the task's documents when the internet has nothing, БЛОК only for a critical question`, () => {
    const s = internetSection(file);
    assert.match(s, /(not|n't)\s+find|nothing|не намер/i, 'К4: when the agent does not find it on the internet');
    assert.match(s, /document|документ/i, "К4: goes on with the most reasonable answer from the task's documents");
    assert.match(s, /summary|report|резюме|отчет/i, 'К4: and writes it in the summary');
    assert.match(s, /БЛОК/, 'К4: БЛОК stays');
    assert.match(s, /critical|критич/i, 'К4: only for a critical question without a source (INV-96)');
  });
}

// --- К5 ---

test('К5: agents/reviewer.md has no WebFetch or WebSearch in its tools', () => {
  const tools = frontMatterTools('agents/reviewer.md');
  for (const tool of WEB_TOOLS) assert.ok(!tools.includes(tool), `К5: reviewer tools without ${tool}`);
  assert.doesNotMatch(read('agents/reviewer.md'), /WebFetch|WebSearch/, 'К5: the reviewer is not told to use them');
});

test('К5: review.yml and the review script give the reviewer no WebFetch or WebSearch', () => {
  assert.doesNotMatch(read('.github/workflows/review.yml'), /WebFetch|WebSearch/); // К5
  const script = read('scripts/review-pr.mjs'); // review.yml runs it; its --allowedTools is the reviewer's list
  assert.doesNotMatch(script, /WebFetch|WebSearch/); // К5
  assert.match(script, /'--allowedTools',\s*'Read',\s*'Grep',\s*'Glob'\]/); // К5: the reviewer's list stays Read, Grep, Glob
});

// --- К6 ---

test('К6: CI runs claude plugin validate . and node --test factory/test/*.test.mjs', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /claude plugin validate \./); // К6
  assert.match(ci, /node --test factory\/test\/\*\.test\.mjs/); // К6
});

const claudeBin = spawnSync('claude', ['--version'], { encoding: 'utf8' });
test('К6: claude plugin validate . passes with the new agent tools', { skip: claudeBin.status !== 0 && 'claude is not on PATH (CI has it)' }, () => {
  const run = spawnSync('claude', ['plugin', 'validate', '.'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, `К6: claude plugin validate .\n${run.stdout}\n${run.stderr}`);
});
