import { spawn } from 'node:child_process';
import fs from 'node:fs';

// Runs one session process with its stdout in resultFile and its stderr in logFile (INV-195). The child writes to the
// files itself, so a runner loop that is busy (execFileSync of git or gh) cannot make it lose output, as a full pipe
// buffer did: the result of 01.12.2026 was cut at 8192 bytes.
// Resolves, never rejects: { code, stdout, bytes } after the process ends, or { code: null, stdout, bytes, spawnError }
// when it could not start (К6). onStart(child) is called once, when the process has started.
export function runProcess({ command = 'claude', args, cwd, env, resultFile, logFile, onStart = () => {} }) {
  return new Promise((resolve) => {
    const resultFd = fs.openSync(resultFile, 'w');
    const logFd = fs.openSync(logFile, 'a');
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ['ignore', resultFd, logFd] });
    } finally {
      // The child has its own copies of the descriptors once spawn returns.
      fs.closeSync(resultFd);
      fs.closeSync(logFd);
    }
    let done = false;
    const finish = (extra) => {
      if (done) return;
      done = true;
      // The size of the file as written, also when it ends in the middle of a character.
      const raw = fs.existsSync(resultFile) ? fs.readFileSync(resultFile) : Buffer.alloc(0);
      resolve({ ...extra, stdout: raw.toString('utf8'), bytes: raw.length });
    };
    child.on('spawn', () => onStart(child));
    child.on('error', (error) => finish({ code: null, spawnError: error }));
    child.on('close', (code) => finish({ code }));
  });
}
