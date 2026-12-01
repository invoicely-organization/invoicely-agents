// The knowledge folder (Yoan, 01.12.2026): one folder on the runner's machine with everything the project knows, which
// every agent session may read like code. Before it an agent saw only its task and the documents the task linked: not
// the ADRs, not the prototypes, not the other tasks' design sheets. The folder is outside the repos (they are public):
//   linear/<project>/<document>.md   every Linear document, refreshed here once an hour
//   prototype/                       the prototypes (put there by hand; the runner never writes them)
//   README.md                        what is where and which source wins
import fs from 'node:fs';
import path from 'node:path';

export const KNOWLEDGE_SYNC_MS = 60 * 60 * 1000;

const DOCUMENTS_QUERY = `query($after: String) {
  documents(first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { title url slugId updatedAt content project { name } initiative { name } issue { identifier } }
  }
}`;

// A name that is safe as one path segment on macOS and Linux, and short enough to read.
export function safeName(text) {
  const name = String(text ?? '').replace(/[/\\:*?"<>|\0]/g, '-').replace(/\s+/g, ' ').replace(/^\.+/, '').trim().slice(0, 110).trim();
  return name || 'без име';
}

// Where a Linear document lives in the folder, relative to it: by its project, else its initiative, else its task.
export function knowledgePath(doc) {
  const folder = doc.project?.name ?? (doc.initiative ? `Инициатива ${doc.initiative.name}` : doc.issue ? 'Към задачи' : 'Други');
  return path.join('linear', safeName(folder), `${safeName(doc.title)}.md`);
}

// The file of a document: its title, where it is in Linear, when it last changed, then its text as it is.
export function knowledgeFileText(doc) {
  const head = [`> Linear: ${doc.url ?? ''}`, `> Последна промяна: ${String(doc.updatedAt ?? '').slice(0, 10)}`, ...(doc.issue ? [`> Към задача: ${doc.issue.identifier}`] : [])];
  return `# ${doc.title}\n\n${head.join('\n')}\n\n${doc.content ?? ''}\n`;
}

export const knowledgeSyncDue = ({ lastMs, now, everyMs = KNOWLEDGE_SYNC_MS }) => !lastMs || now - lastMs >= everyMs;

// Writes every Linear document into <dir>/linear and removes the files of documents that are gone. Reads as Yoan: the
// runner's own Linear app does not see documents kept at the level of an initiative. Returns how many were written.
export async function syncKnowledge({ linear, dir, fsImpl = fs }) {
  const docs = [];
  for (let after = null; ;) {
    const page = (await linear(DOCUMENTS_QUERY, { after }, { asYoan: true }))?.documents;
    if (!page) throw new Error('Linear gave no documents');
    docs.push(...page.nodes);
    if (!page.pageInfo?.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  const root = path.join(dir, 'linear');
  const written = new Set();
  for (const doc of docs) {
    // Two documents with one title in one project keep a file each: the later ones carry their Linear id in the name.
    let file = path.join(dir, knowledgePath(doc));
    if (written.has(file)) file = file.replace(/\.md$/, ` (${safeName(doc.slugId ?? written.size)}).md`);
    fsImpl.mkdirSync(path.dirname(file), { recursive: true });
    fsImpl.writeFileSync(file, knowledgeFileText(doc));
    written.add(file);
  }
  // A document deleted or moved in Linear leaves no stale copy for an agent to follow.
  if (fsImpl.existsSync(root)) {
    for (const folder of fsImpl.readdirSync(root, { withFileTypes: true })) {
      if (!folder.isDirectory()) continue;
      const folderPath = path.join(root, folder.name);
      for (const name of fsImpl.readdirSync(folderPath)) {
        const file = path.join(folderPath, name);
        if (name.endsWith('.md') && !written.has(file)) fsImpl.rmSync(file);
      }
      if (fsImpl.readdirSync(folderPath).length === 0) fsImpl.rmdirSync(folderPath);
    }
  }
  return written.size;
}

// What a new session is told about the folder; `role` is the task's role label ('frontend', 'backend' or null).
export function knowledgeSection(dir, role = null) {
  return [
    '<knowledge>',
    `Everything the project knows is in ${dir}, a read-only folder outside the repo. Read it with Grep and Read as you read code; never write to it and never copy its files into the repo (the repo is public). Start with its README.md.`,
    '- `linear/`: every document of the Linear workspace: Discovery 1–5 (what v1 is), the ADRs in "Архитектура", Konstantin\'s rules and answers and the public sources in "Източници", the design sheets and E2E scenarios of M1, M2 and M3, the stages of v1.',
    '- `prototype/`: the prototypes Yoan approved: `prototype/invoicly-ui` (design tokens, base components, the shell, the 15 user paths) and `prototype/html` (the clickable prototype and the map of its screens).',
    'Which source wins: what is built and for whom comes from the task, then Discovery and the ADRs; the prototype is older than Discovery and shows things that are not in v1, so never build a screen or a step only because the prototype has it. How a screen looks and how the user moves through it comes from the prototype wherever the task is silent.',
    'Before you ask anything or decide a product question yourself, grep this folder for it. In your summary name the file you took a decision from.',
    ...(role === 'frontend' ? [
      'For this frontend task: before you build or change a screen, find it in the prototype (grep `prototype/` for the screen\'s name or its texts) and follow its layout, the order of its steps, what is a page and what is a dialog, and the wording of its buttons, unless the task says otherwise. Colours, sizes and spacing come only from the theme tokens of the app: never copy a literal value from the prototype\'s CSS into a screen. When the theme lacks a token the prototype\'s look needs, say so in your summary instead of writing the value in place. When the prototype has no such screen, say so in your summary and build it from the shared components.',
    ] : []),
    '</knowledge>',
  ].join('\n');
}
