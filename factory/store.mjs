// The runner's queue (queue.json) and ledger (runs.jsonl), written by several steps at once (INV-97).
//
// Every function here is synchronous: a read-modify-write of the queue has no await between the read and the write,
// so steps that run at the same time in the runner's one process never interleave and no change is lost. The queue
// is written to a temporary file and renamed, so a reader (factory status, a crash halfway) never sees half a file.
import fs from 'node:fs';
import path from 'node:path';

export function readQueue(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

export function writeQueue(file, queue) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(queue, null, 2));
  fs.renameSync(tmp, file);
}

// Change one queue item by its task id; null removes it, an undefined field is deleted. The file is re-read, so
// changes made meanwhile stay.
export function updateItem(file, issue, change) {
  const queue = readQueue(file);
  const at = queue.findIndex((t) => t.issue === issue);
  if (at === -1) return;
  if (change === null) queue.splice(at, 1);
  else {
    queue[at] = { ...queue[at], ...change };
    for (const key of Object.keys(queue[at])) if (queue[at][key] === undefined) delete queue[at][key];
  }
  writeQueue(file, queue);
}

// One JSON line per entry, appended in one write.
export function appendLedger(file, entry) {
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}
