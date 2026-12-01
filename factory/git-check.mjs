// The runner's check of a session's diff (INV-64): after every session, the files it changed must be ones its role may
// write (policies/role-guard.yaml), whether it wrote them through Write and Edit or through Bash.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decideWrite, loadPolicy } from '../hooks/lib/policy.mjs';

const git = (cwd, args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).toString().trim();
const gitZ = (cwd, args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).toString().split('\0').filter(Boolean);

export function mergeInProgress(wt) {
  return fs.existsSync(path.resolve(wt, git(wt, ['rev-parse', '--git-dir']), 'MERGE_HEAD'));
}

// origin/main has a commit that is not in the copy's HEAD (INV-191 К4, К8). With `env` the copy fetches origin first
// (the bot's credentials); without it, origin/main is as the last fetch left it.
export function mainAhead(wt, env = null) {
  if (env) execFileSync('git', ['fetch', '-q', 'origin'], { cwd: wt, env, stdio: ['ignore', 'pipe', 'pipe'] });
  return gitRun(wt, ['merge-base', '--is-ancestor', 'origin/main', 'HEAD']).code !== 0;
}

// Fetches origin and merges origin/main into the copy, without the repo's hooks (INV-191 Какво правим 2). On a
// conflict the merge stays open and the unmerged files are given, for the conflict path of INV-186/187 (К7).
export function mergeOriginMain(wt, env = process.env) {
  const run = (args) => execFileSync('git', args, { cwd: wt, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  run(['fetch', '-q', 'origin']);
  try {
    run(['-c', 'core.hooksPath=/dev/null', 'merge', '-q', '--no-edit', 'origin/main']);
    return { merged: true };
  } catch {
    const conflicts = unmergedFiles(wt);
    if (conflicts.length) return { conflicts };
    throw new Error('git merge origin/main failed without conflicts');
  }
}

// Files git still marks as conflicted.
export function unmergedFiles(wt) {
  return [...new Set(git(wt, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean))];
}

// A conflict is resolved by its content (INV-186): a file still holds one while a line starts with a conflict marker.
export function hasConflictMarkers(text) {
  return /^(<<<<<<<|=======|>>>>>>>)/m.test(String(text ?? ''));
}

// The agent may not run git add, so a file it resolved stays "unmerged" in the index: the runner stages every unmerged
// file without markers itself (a file deleted in the copy is staged as deleted) and lists those that still have them.
// only: the files to look at (INV-187: after test-author's step, its own files only; a "deleted/changed" file of the
// implementer has no markers, and staged it would count as "comes back" without the implementer's choice).
export function settleConflicts(wt, only = null) {
  const { resolved, unresolved } = openConflicts(wt, only);
  for (const file of resolved) git(wt, ['add', '-A', '--', file]);
  return { resolved, unresolved };
}

// The same split as settleConflicts, without staging anything: for a session that wrote outside its role, whose files
// the runner must not take as settled (a staged conflict file counts as the runner's in touchedFiles, INV-187).
export function openConflicts(wt, only = null) {
  const resolved = [];
  const unresolved = [];
  const wanted = only ? new Set(only) : null;
  for (const file of unmergedFiles(wt).filter((f) => !wanted || wanted.has(f))) {
    const full = path.join(wt, file);
    if (fs.existsSync(full) && hasConflictMarkers(fs.readFileSync(full, 'utf8'))) unresolved.push(file);
    else resolved.push(file);
  }
  return { resolved, unresolved };
}

// Both versions of each file in conflict: as on the branch (stage 2) and as in main (stage 3); '' when a side has none.
export function conflictSides(wt, files) {
  const show = (stage, file) => {
    try {
      return execFileSync('git', ['show', `:${stage}:${file}`], { cwd: wt, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).toString();
    } catch {
      return '';
    }
  };
  return files.map((file) => ({ file, branch: show(2, file), main: show(3, file) }));
}

// git's own output, also when it exits with a code (merge-file gives the number of conflicts as its exit code).
function gitRun(cwd, args) {
  try {
    return { code: 0, out: execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }) };
  } catch (error) {
    return { code: typeof error.status === 'number' ? error.status : -1, out: error.stdout ?? Buffer.alloc(0) };
  }
}

// A file's content at a revision or an index stage ("<rev>:<file>", ":2:<file>"); null when that side has no file.
function blobAt(wt, spec) {
  const r = gitRun(wt, ['cat-file', 'blob', spec]);
  return r.code === 0 ? r.out : null;
}

// The file as it is in the copy now; null when it is deleted.
function workingAt(wt, file) {
  const full = path.join(wt, file);
  return fs.existsSync(full) ? fs.readFileSync(full) : null;
}

const same = (a, b) => (a === null || b === null ? a === b : a.equals(b));

// `git merge-file -p <ours> <base> <theirs>` on three contents (Agent notes INV-187): { clean, out }, clean when git
// merged them without a conflict (exit code 0). A missing base is an empty file, as for a file both sides added.
function mergeFile(wt, ours, base, theirs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoicely-merge-file-'));
  try {
    const files = [['ours', ours], ['base', base], ['theirs', theirs]].map(([name, content]) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, content ?? Buffer.alloc(0));
      return file;
    });
    const style = gitRun(wt, ['config', '--get', 'merge.conflictStyle']).out.toString().trim();
    const flag = style === 'diff3' ? ['--diff3'] : style === 'zdiff3' ? ['--zdiff3'] : [];
    // git merge (merge-ort) compares lines with histogram, not with merge-file's default myers
    // (https://git-scm.com/docs/merge-strategies). A git too old for the option answers with a usage error (129).
    let r = gitRun(wt, ['merge-file', '-p', '--diff-algorithm=histogram', ...flag, ...files]);
    if (r.code >= 128) r = gitRun(wt, ['merge-file', '-p', ...flag, ...files]);
    return { clean: r.code === 0, out: r.out };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// What git gives for a file when it merges main into the branch by itself, or undefined when it cannot (a conflict).
// null: the file is deleted.
function cleanMerge(wt, file, before, mergeBase) {
  const ours = blobAt(wt, `${before}:${file}`);
  const base = blobAt(wt, `${mergeBase}:${file}`);
  const theirs = blobAt(wt, `MERGE_HEAD:${file}`);
  if (same(ours, theirs) || same(base, theirs)) return ours;
  if (same(base, ours)) return theirs;
  if (ours === null || theirs === null) return undefined;
  const merged = mergeFile(wt, ours, base, theirs);
  return merged.clean ? merged.out : undefined;
}

// The marker lines with git's labels left out (HEAD, main, a commit), so that git's own markers compare equal to
// those of merge-file.
const markerless = (buffer) => buffer.toString('utf8').replace(/^(<{7}|>{7}|\|{7})(?: .*)?$/gm, '$1');

// A file still unmerged and exactly as git left it: the merge of both sides with git's markers, or, for a file one
// side deleted, the other side's version.
function untouchedConflict(wt, file) {
  const ours = blobAt(wt, `:2:${file}`);
  const theirs = blobAt(wt, `:3:${file}`);
  const working = workingAt(wt, file);
  if (working === null) return false;
  if (ours === null || theirs === null) return same(working, ours ?? theirs);
  return markerless(working) === markerless(mergeFile(wt, ours, blobAt(wt, `:1:${file}`), theirs).out);
}

// The files a session changed: against the commit it started from, plus new files. While the runner's merge of main
// is open, a file is not the session's when it is
//   - exactly as in main, for a file main changed (it came from main);
//   - exactly what git gives when it merges both sides by itself, for a file git merged cleanly (INV-187 К1);
//   - still in conflict and exactly as git left it, with git's markers (К5: another role's conflict, untouched);
//   - a conflict the runner already settled after an earlier step and unchanged since (К5: test-author's resolution).
// Any other change, a deleted test included, is the session's (К2). The runner checks a session before it settles the
// session's own conflicts, and settles none of them when the session wrote outside its role, so the last case is never
// the session's own resolution, also not on its second try.
export function touchedFiles(wt, before) {
  const files = new Set([...gitZ(wt, ['diff', '--no-renames', '--name-only', '-z', before]), ...gitZ(wt, ['ls-files', '--others', '--exclude-standard', '-z'])]);
  if (!mergeInProgress(wt)) return [...files];
  const mergeBase = git(wt, ['merge-base', before, 'MERGE_HEAD']);
  const fromMain = new Set(gitZ(wt, ['diff', '--no-renames', '--name-only', '-z', mergeBase, 'MERGE_HEAD']));
  const unmerged = new Set(unmergedFiles(wt));
  const notSessions = (file) => {
    const working = workingAt(wt, file);
    if (fromMain.has(file) && same(blobAt(wt, `MERGE_HEAD:${file}`), working)) return true;
    if (unmerged.has(file)) return untouchedConflict(wt, file);
    const expected = cleanMerge(wt, file, before, mergeBase);
    if (expected !== undefined) return same(expected, working);
    return same(blobAt(wt, `:0:${file}`), working);
  };
  return [...files].filter((file) => !notSessions(file));
}

// The kind of each file in conflict, as `git status --porcelain` gives it (Agent notes INV-187): 'UU' changed on both
// sides, 'DU' deleted on the branch and changed in main, 'UD' the other way round, 'AA' added on both sides.
const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
export function conflictKinds(wt) {
  return gitZ(wt, ['status', '--porcelain', '--no-renames', '-z'])
    .map((entry) => ({ file: entry.slice(3), kind: entry.slice(0, 2) }))
    .filter((e) => CONFLICT_CODES.has(e.kind))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

// Who resolves each file in conflict (INV-187 К3): a file the implementer may not write (tests, e2e/**) goes to
// test-author, the rest to the implementer.
export function conflictOwners(files, policyFile) {
  const policy = loadPolicy(policyFile);
  const owners = { 'test-author': [], implementer: [] };
  for (const file of files) owners[decideWrite(policy, 'implementer', file).allowed ? 'implementer' : 'test-author'].push(file);
  return owners;
}

// What test-author's message carries for each file in conflict (К3, К4): its kind, the branch's version and main's
// (null for the side that deleted it), and what main changed, as the diff from the merge base to main.
export function conflictDetails(wt, files) {
  const kinds = new Map(conflictKinds(wt).map((c) => [c.file, c.kind]));
  const mergeBase = git(wt, ['merge-base', 'HEAD', 'MERGE_HEAD']);
  const text = (spec) => blobAt(wt, spec)?.toString('utf8') ?? null;
  return files.map((file) => ({
    file,
    kind: kinds.get(file) ?? 'UU',
    branch: text(`:2:${file}`),
    main: text(`:3:${file}`),
    mainDiff: gitRun(wt, ['diff', '--no-renames', mergeBase, 'MERGE_HEAD', '--', file]).out.toString('utf8'),
  }));
}

// Why each changed file is outside the role, or [] when the session kept to it.
export function policyViolations(wt, before, role, policyFile) {
  const policy = loadPolicy(policyFile);
  return touchedFiles(wt, before).map((file) => decideWrite(policy, role, file)).filter((d) => !d.allowed).map((d) => d.reason);
}
