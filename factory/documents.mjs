// The Linear documents a task links, for the agents, which do not see Linear (INV-71). The runner reads them at the
// start of every new session and gives their full text to test-author and the implementer in the prompt, and to the
// reviewer in the PR description. A task without acceptance criteria ("Критерии за приемане" or "Как проверявам") starts no session.

// https://linear.app/<workspace>/document/<slug>; the slugId is the part after the slug's last dash.
const DOCUMENT_URL = /https:\/\/linear\.app\/[^/\s)>\]]+\/document\/([A-Za-z0-9-]+)/g;

// The slugIds of the documents linked in the text, in order of first appearance, without duplicates.
export function documentLinks(text) {
  const slugs = [];
  for (const match of String(text ?? '').matchAll(DOCUMENT_URL)) {
    const slugId = match[1].split('-').filter(Boolean).pop();
    if (slugId && !slugs.includes(slugId)) slugs.push(slugId);
  }
  return slugs;
}

// "Как проверявам" (older tasks) or "Критерии за приемане" (the INV-82 template); "Как проверявам на staging" does not
// match, because its steps are not criteria (INV-93).
const CHECKS_HEADING = /^\s*(?:#{1,6}\s*|\*\*)(?:Как проверявам|Критерии за приемане)(?:\*\*)?\s*:?\s*$/u;
const SECTION_END = /^\s*(?:#{1,6}\s|\+\+\+)/;

// The text of the criteria section: the first non-empty one when the task has several, '' when all are empty, null
// when the task has none.
export function checksSection(text) {
  const lines = String(text ?? '').split('\n');
  let found = null;
  lines.forEach((line, at) => {
    if (found || !CHECKS_HEADING.test(line)) return;
    const body = [];
    for (const next of lines.slice(at + 1)) {
      if (SECTION_END.test(next)) break;
      body.push(next);
    }
    found = body.join('\n').trim();
  });
  return found;
}

// Whether a session may start: 'ask' when the criteria are missing or empty, or a linked document cannot be read.
export function sessionGate({ text, unreadable = [] }) {
  const checks = checksSection(text);
  if (checks === null) {
    return { action: 'ask', what: 'задачата няма раздел "Критерии за приемане" или "Как проверявам", а без критерии за приемане runner-ът не пуска сесия.' };
  }
  if (checks === '') {
    return { action: 'ask', what: 'разделът "Критерии за приемане" или "Как проверявам" на задачата е празен, а без критерии за приемане runner-ът не пуска сесия.' };
  }
  if (unreadable.length) {
    return { action: 'ask', what: `runner-ът не може да прочете ${unreadable.length === 1 ? 'документа' : 'документите'} от Linear, ${unreadable.length === 1 ? 'който задачата посочва' : 'които задачата посочва'}: ${unreadable.join(', ')} (изтрит или без достъп).` };
  }
  return { action: 'run' };
}

const DOCUMENT_QUERY = 'query($id:String!){document(id:$id){id title content url}}';

// One document by its id or slugId with the runner's Linear client; null when Linear cannot give it.
export async function linearDocument(linear, slugId) {
  try {
    const doc = (await linear(DOCUMENT_QUERY, { id: slugId }))?.document;
    return doc ? { id: doc.id, title: doc.title, content: doc.content ?? '', url: doc.url } : null;
  } catch {
    return null;
  }
}

// The "Речник" document of the project "Архитектура", or null when there is none.
export async function linearGlossary(linear) {
  const data = await linear('query{projects(first:5,filter:{name:{eq:"Архитектура"}}){nodes{documents(first:100){nodes{id title content url}}}}}', {});
  const doc = (data?.projects?.nodes ?? []).flatMap((p) => p.documents?.nodes ?? []).find((d) => d.title?.trim() === 'Речник');
  return doc ? { id: doc.id, title: doc.title, content: doc.content ?? '', url: doc.url } : null;
}

// The documents of a task: the linked ones in order, then the glossary for invoicely tasks. unreadable: the slugIds
// getDocument could not give.
export async function taskDocuments({ text, repo, getDocument, findGlossary }) {
  const docs = [];
  const unreadable = [];
  for (const slugId of documentLinks(text)) {
    let doc = null;
    try {
      doc = await getDocument(slugId);
    } catch {
      doc = null;
    }
    if (doc) docs.push(doc);
    else unreadable.push(slugId);
  }
  if (repo === 'invoicely') {
    const glossary = await findGlossary();
    if (glossary && !docs.some((d) => d.id === glossary.id)) docs.push(glossary);
  }
  return { docs, unreadable };
}

const attr = (value) => String(value ?? '').replace(/"/g, '&quot;');

// The {DOCUMENTS} text of the session prompts: a block per document, headed by its title.
export function documentsBlock(docs) {
  if (!docs?.length) return '';
  return [
    'The Linear documents the task links (and the glossary, for the invoicely repo), read from Linear at the start of this session. They are sources of truth with the task:',
    '',
    ...docs.map((d) => `<document title="${attr(d.title)}" url="${attr(d.url)}">\n# ${d.title}\n\n${String(d.content ?? '').trim()}\n</document>\n`),
  ].join('\n').trim();
}

// --- The sources an agent decides a question from (INV-96) ---

// The Linear documents an agent checks before it asks Yoan anything; the runner reads them with linearDocument by
// slugId. The only list of them in the runner.
export const SOURCE_DOCUMENTS = [
  { title: 'Discovery 1: Продукт и обхват v1', slugId: '56490ba82b5d' },
  { title: 'Discovery 2: Счетоводни правила и данни', slugId: 'd07b8efcf7a5' },
  { title: 'Discovery 3: AI в продукта', slugId: '08fc32d6adfb' },
  { title: 'Discovery 4: Конкуренти, какво взимаме', slugId: '7c6c299abfc4' },
  { title: 'Discovery 5: Отворени въпроси и следващи стъпки', slugId: '619d67ca2a83' },
  { title: 'Константин: отговорите от 18.11.2026', slugId: 'da41bab3b199' },
  { title: 'Въпросите към Константин: отговори по закона (25.11.2026)', slugId: '5142a796f6ea' },
];

// The message a question without a БЛОК line goes back with (INV-96 К1): decide it from the sources, and write the
// decision and its source in the summary. docs: the task's documents and the source documents, as linearDocument
// gives them; their whole text follows the instruction, as in a new session's prompt.
export function selfDecideMessage(docs) {
  const named = SOURCE_DOCUMENTS.map((d) => `"${d.title}"`).join(', ');
  return [
    'Your question did not go to Yoan: the runner does not wait for him. Decide it yourself from these sources, in this order:',
    '- the documents the task links;',
    `- Discovery 1–5 and the two documents with Константин's answers: ${named};`,
    '- the law on lex.bg (ЗДДС, ППЗДДС, ЗСч, ЗКПО, КСО and the others) and НАП on nra.bg.',
    'Their text is below. Then finish the same instructions with your decision. In your summary ("резюме") write what you decided and its source ("източник"), as a line "Решение: <what you decided>; източник: <the document, the article of the law or the nra.bg page>".',
    'Only a critical question that none of these sources settles stops the task: then end with the three lines and a line "БЛОК: <the question>; проверих: <the sources you checked>", then RESULT: QUESTION.',
    '',
    documentsBlock(docs),
  ].join('\n').trim();
}

// The collapsed "Документи" section of the PR description, at most `limit` characters: longer documents go in from
// their start, with a note that they are cut.
export function prDocumentsSection(docs, limit = 65000) {
  if (!docs?.length) return '';
  const open = `<details>\n<summary>Документи (${docs.length})</summary>\n\n`;
  const close = '\n\n</details>';
  const body = docs.map((d) => `### ${d.title}\n\n${d.url ?? ''}\n\n${String(d.content ?? '').trim()}`).join('\n\n---\n\n');
  if (open.length + body.length + close.length <= limit) return `${open}${body}${close}`;
  const note = '> Документите са съкратени: тук е само началото им, пълният текст е в Linear.\n\n';
  const cutMark = '\n\n[...]';
  const room = limit - open.length - note.length - cutMark.length - close.length;
  if (room <= 0) return '';
  return `${open}${note}${body.slice(0, room)}${cutMark}${close}`;
}
