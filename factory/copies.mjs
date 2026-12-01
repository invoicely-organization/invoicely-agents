// Removing the working copy of a merged task without making the runner wait (Yoan, 01.12.2026). `git worktree remove`
// deletes the whole folder before it returns, node_modules included: several minutes in which the runner started no
// session and merged nothing. Here the folder is moved aside (one rename, instant), git forgets the copy, and the
// files are deleted by a process of their own that the runner does not wait for.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Deletes a folder in the background; the runner does not wait for it and does not die with it.
export function deleteInBackground(dir, spawnImpl = spawn) {
  const child = spawnImpl('rm', ['-rf', dir], { detached: true, stdio: 'ignore' });
  // An rm that cannot start (EAGAIN) must not stop the runner: the folder stays in the trash for the next start.
  child.on?.('error', () => {});
  child.unref?.();
}

// Removes the copy at `copyPath` of the repo at `repo`. Like `git worktree remove`, it refuses a copy with changes
// that are not committed (ignored files such as node_modules do not count): nothing an agent wrote is lost.
// Returns the folder the copy was moved to. Throws with git's or the file system's own message.
export function removeCopy({ repo, copyPath, trashDir, deleteImpl = deleteInBackground }) {
  if (!fs.existsSync(copyPath)) {
    git(repo, ['worktree', 'prune']);
    return null;
  }
  const dirty = git(copyPath, ['status', '--porcelain']).trim();
  if (dirty) throw new Error(`the copy has changes that are not committed: ${dirty.split('\n')[0].trim()}`);
  fs.mkdirSync(trashDir, { recursive: true });
  const moved = path.join(trashDir, `${path.basename(copyPath)}-${Date.now()}`);
  try {
    fs.renameSync(copyPath, moved);
  } catch (error) {
    // Another disk than the trash folder: a rename cannot cross it, so git removes the copy the slow way.
    if (error.code !== 'EXDEV') throw error;
    git(repo, ['worktree', 'remove', copyPath]);
    return null;
  }
  git(repo, ['worktree', 'prune']);
  deleteImpl(moved);
  return moved;
}

// Folders left in the trash by a runner that stopped before their deletion ended are deleted at the next start.
export function emptyTrash(trashDir, deleteImpl = deleteInBackground) {
  if (!fs.existsSync(trashDir)) return 0;
  const left = fs.readdirSync(trashDir);
  for (const name of left) deleteImpl(path.join(trashDir, name));
  return left.length;
}
