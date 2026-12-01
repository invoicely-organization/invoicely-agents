// The knowledge folder: every agent session may read everything the project knows (Yoan, 01.12.2026).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { knowledgeFileText, knowledgePath, knowledgeSection, knowledgeSyncDue, safeName, syncKnowledge } from '../knowledge.mjs';
import { sessionArgs } from '../lib.mjs';

const doc = (over) => ({ title: 'Discovery 1: Продукт и обхват v1', url: 'https://linear.app/x/document/d1', updatedAt: '2026-11-26T05:54:14.758Z', content: 'Текст.', project: { name: 'Discovery' }, initiative: null, issue: null, ...over });

test('a document goes under its project, else its initiative, else its task; names are safe as file names', () => {
  assert.equal(knowledgePath(doc()), path.join('linear', 'Discovery', 'Discovery 1- Продукт и обхват v1.md'));
  assert.equal(knowledgePath(doc({ project: null, initiative: { name: 'Invoicely v1' }, title: 'Начало тук' })), path.join('linear', 'Инициатива Invoicely v1', 'Начало тук.md'));
  assert.equal(knowledgePath(doc({ project: null, issue: { identifier: 'INV-72' }, title: 'a/b' })), path.join('linear', 'Към задачи', 'a-b.md'));
  assert.equal(knowledgePath(doc({ project: null, title: '' })), path.join('linear', 'Други', 'без име.md'));
  assert.equal(safeName('../../etc/passwd'), '-..-etc-passwd'); // never a path out of the folder
  assert.ok(!safeName('x'.repeat(300)).includes('/') && safeName('x'.repeat(300)).length <= 110);
});

test('the file of a document says where it is in Linear and when it last changed, then holds its text', () => {
  const text = knowledgeFileText(doc({ issue: { identifier: 'INV-72' } }));
  assert.match(text, /^# Discovery 1: Продукт и обхват v1\n/);
  assert.match(text, /> Linear: https:\/\/linear\.app\/x\/document\/d1/);
  assert.match(text, /> Последна промяна: 2026-11-26/);
  assert.match(text, /> Към задача: INV-72/);
  assert.match(text, /\n\nТекст\.\n$/);
});

test('the documents are refreshed once an hour, and at once when never refreshed', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  assert.equal(knowledgeSyncDue({ lastMs: 0, now }), true);
  assert.equal(knowledgeSyncDue({ lastMs: now - 59 * 60 * 1000, now }), false);
  assert.equal(knowledgeSyncDue({ lastMs: now - 60 * 60 * 1000, now }), true);
});

test('a sync writes every page of documents as Yoan, removes the copy of a document that is gone and leaves the prototypes alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-'));
  fs.mkdirSync(path.join(dir, 'linear', 'Discovery'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'linear', 'Стар проект'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'prototype'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'linear', 'Discovery', 'Изтрит.md'), 'old');
  fs.writeFileSync(path.join(dir, 'linear', 'Стар проект', 'Преместен.md'), 'old');
  fs.writeFileSync(path.join(dir, 'prototype', 'screen-map.html'), '<html>');
  fs.writeFileSync(path.join(dir, 'README.md'), 'readme');
  const calls = [];
  const linear = async (query, variables, options) => {
    calls.push({ variables, options });
    return variables.after === null
      ? { documents: { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [doc()] } }
      : { documents: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [doc({ title: 'ADR-001 Frontend архитектура', project: { name: 'Архитектура' } })] } };
  };
  assert.equal(await syncKnowledge({ linear, dir }), 2);
  assert.deepEqual(calls.map((c) => c.variables.after), [null, 'c1']);
  assert.ok(calls.every((c) => c.options.asYoan === true)); // the runner's app does not see initiative documents
  assert.deepEqual(fs.readdirSync(path.join(dir, 'linear')).sort(), ['Discovery', 'Архитектура']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'linear', 'Discovery')), ['Discovery 1- Продукт и обхват v1.md']);
  assert.equal(fs.readFileSync(path.join(dir, 'prototype', 'screen-map.html'), 'utf8'), '<html>');
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), 'readme');
});

test('two documents with the same title in one project keep a file each', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-'));
  const nodes = [doc({ title: 'Бележки', content: 'първи', slugId: 'aaa111' }), doc({ title: 'Бележки', content: 'втори', slugId: 'bbb222' })];
  const linear = async () => ({ documents: { pageInfo: { hasNextPage: false }, nodes } });
  assert.equal(await syncKnowledge({ linear, dir }), 2);
  const folder = path.join(dir, 'linear', 'Discovery');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['Бележки (bbb222).md', 'Бележки.md']);
  assert.match(fs.readFileSync(path.join(folder, 'Бележки.md'), 'utf8'), /първи/);
  assert.match(fs.readFileSync(path.join(folder, 'Бележки (bbb222).md'), 'utf8'), /втори/);
});

test('a Linear that gives nothing leaves the last copy in place', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-'));
  fs.mkdirSync(path.join(dir, 'linear', 'Discovery'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'linear', 'Discovery', 'D1.md'), 'kept');
  await assert.rejects(syncKnowledge({ linear: async () => null, dir }), /no documents/);
  assert.equal(fs.readFileSync(path.join(dir, 'linear', 'Discovery', 'D1.md'), 'utf8'), 'kept');
});

test('a session is told where the folder is, that it is read-only and which source wins', () => {
  const text = knowledgeSection('/Users/x/projects/invoicely-knowledge');
  assert.match(text, /^<knowledge>\n/);
  assert.match(text, /\/Users\/x\/projects\/invoicely-knowledge/);
  assert.match(text, /never write to it and never copy its files into the repo/);
  assert.match(text, /comes from the task, then Discovery and the ADRs/);
  assert.match(text, /never build a screen or a step only because the prototype has it/);
  assert.match(text, /comes from the prototype wherever the task is silent/);
  assert.doesNotMatch(text, /For this frontend task/);
});

test('a frontend task is told to find its screen in the prototype first and to take values only from the theme tokens', () => {
  const text = knowledgeSection('/k', 'frontend');
  assert.match(text, /before you build or change a screen, find it in the prototype/);
  assert.match(text, /never copy a literal value from the prototype's CSS/);
  assert.doesNotMatch(knowledgeSection('/k', 'backend'), /For this frontend task/);
});

test('a session may read the folders it is given with --add-dir, and gets none when there are none', () => {
  const base = { role: 'implementer', prompt: 'p', pluginDir: '/p', sandboxFile: '/s.json' };
  const args = sessionArgs({ ...base, addDirs: ['/Users/x/projects/invoicely-knowledge'] });
  assert.equal(args[args.indexOf('--add-dir') + 1], '/Users/x/projects/invoicely-knowledge');
  assert.ok(!sessionArgs(base).includes('--add-dir'));
  // read only: Edit and Write are refused in the folder by rule
  const denied = args.slice(args.indexOf('--disallowedTools') + 1);
  assert.deepEqual(denied, ['Edit(//Users/x/projects/invoicely-knowledge/**)', 'Write(//Users/x/projects/invoicely-knowledge/**)']);
  assert.ok(!sessionArgs(base).includes('--disallowedTools'));
});
