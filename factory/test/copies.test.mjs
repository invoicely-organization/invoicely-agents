// A merged task's working copy is removed without the runner waiting for its files to be deleted (Yoan, 01.12.2026).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { deleteInBackground, emptyTrash, removeCopy } from '../copies.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function repoWithCopy() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'copies-')));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'start');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  git(repo, 'add', '.gitignore');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'ignore');
  const copyPath = path.join(repo, '.claude', 'worktrees', 'inv-1-task');
  git(repo, 'worktree', 'add', '-q', '-b', 'inv-1-task', copyPath);
  fs.mkdirSync(path.join(copyPath, 'node_modules', 'big'), { recursive: true });
  fs.writeFileSync(path.join(copyPath, 'node_modules', 'big', 'file.js'), 'x');
  return { root, repo, copyPath, trashDir: path.join(root, 'trash') };
}

test('a clean copy is moved aside at once, git forgets it, and the deletion is left to the background', () => {
  const { repo, copyPath, trashDir } = repoWithCopy();
  const deleted = [];
  const moved = removeCopy({ repo, copyPath, trashDir, deleteImpl: (dir) => deleted.push(dir) });
  assert.equal(fs.existsSync(copyPath), false);
  assert.ok(moved.startsWith(path.join(trashDir, 'inv-1-task-')));
  assert.ok(fs.existsSync(path.join(moved, 'node_modules', 'big', 'file.js'))); // not deleted by the runner itself
  assert.deepEqual(deleted, [moved]);
  assert.doesNotMatch(git(repo, 'worktree', 'list'), /inv-1-task/);
  git(repo, 'branch', '-D', 'inv-1-task'); // the branch is free again, as after `git worktree remove`
});

test('a copy with work that is not committed is refused and stays where it is', () => {
  const { repo, copyPath, trashDir } = repoWithCopy();
  fs.writeFileSync(path.join(copyPath, 'new-file.ts'), 'work');
  assert.throws(() => removeCopy({ repo, copyPath, trashDir, deleteImpl: () => assert.fail('nothing is deleted') }), /not committed: \?\? new-file\.ts/);
  assert.ok(fs.existsSync(path.join(copyPath, 'new-file.ts')));
  assert.match(git(repo, 'worktree', 'list'), /inv-1-task/);
});

test('a copy whose folder is already gone is only forgotten by git', () => {
  const { repo, copyPath, trashDir } = repoWithCopy();
  fs.rmSync(copyPath, { recursive: true });
  assert.equal(removeCopy({ repo, copyPath, trashDir, deleteImpl: () => assert.fail('nothing to delete') }), null);
  assert.doesNotMatch(git(repo, 'worktree', 'list'), /inv-1-task/);
});

test('what a stopped runner left in the trash is deleted at the next start', () => {
  const { trashDir } = repoWithCopy();
  assert.equal(emptyTrash(trashDir, () => assert.fail('no trash folder yet')), 0);
  fs.mkdirSync(path.join(trashDir, 'inv-2-old-1'), { recursive: true });
  fs.mkdirSync(path.join(trashDir, 'inv-3-old-2'), { recursive: true });
  const deleted = [];
  assert.equal(emptyTrash(trashDir, (dir) => deleted.push(path.basename(dir))), 2);
  assert.deepEqual(deleted.sort(), ['inv-2-old-1', 'inv-3-old-2']);
});

test('an rm that cannot start does not stop the runner: its error has a listener', () => {
  const listeners = [];
  const child = { on: (event) => listeners.push(event), unref: () => {} };
  deleteInBackground('/tmp/x', () => child);
  assert.deepEqual(listeners, ['error']);
});
