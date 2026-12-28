// The made-up plans in server/test-plans/ and what they must contain.
//
//   node server/test-plans-test.ts                the test, part of `npm test`
//   node server/test-plans-test.ts --registered   counts the same shapes in the plan
//                                                 files registered on this computer
//
// Anyone can run the suite: a clean clone has no registered projects, so the
// plans in server/test-plans/ stand in for them. roundtrip-test.ts and
// search-test.ts read them in every run, also when projects are registered.
//
// Three things are checked here:
//   1. Every shape in FORMS and ARCHIVE_FORMS exists in at least one plan. A
//      shape that disappears from the files would otherwise go unnoticed: the
//      tests that read them would stay green with less to read.
//   2. The parser reads each plan the way EXPECTED says. It is written by hand,
//      not copied from the parser.
//   3. A wrong or missing folder is an error, never a shorter list.
//
// `--registered` prints counts and shape names, never text from the files. It
// fails when a registered plan has a shape that the made-up plans lack. Run it
// when the format changes; it is not part of the suite, because a new way of
// writing a card must not stop a commit in an unrelated project.
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { archivePath } from './archive-file.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SAMPLE_PLANS_DIR, samplePlans } from '../tools/registry-check.ts';
import { parsePlan } from './parser.ts';
import type { Plan } from './parser.ts';
import { expandPath, loadConfig } from './project-registry.ts';

// ── The shapes ──────────────────────────────────────────────────────────────
//
// Each shape is a check on the RAW text and never asks the parser: a shape the
// parser misreads must still be found here.

const lines = (text: string) => text.split(/\r?\n/);
const count = (re: RegExp) => (text: string) => lines(text).filter(l => re.test(l)).length;

/** One block per `###`/`####` heading, up to the next heading of any kind. */
function blocks(text: string): string[][] {
  const out: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines(text)) {
    if (/^#{3,4}\s+\S/.test(line)) { current = [line]; out.push(current); }
    else if (/^##\s+\S/.test(line)) current = null;
    else if (current) current.push(line);
  }
  return out;
}

const FIELD = /^\s*-\s+\*\*([^:*]+):\*\*\s*(.*)$/;
const NAMES = {
  en: ['Value', 'Size', 'Type', 'Assigned', 'Added', 'Planned', 'Started', 'Completed'],
  sv: ['Värde', 'Storlek', 'Typ', 'Tilldelad', 'Tillagd', 'Planerad', 'Startad', 'Klar'],
};
const KNOWN = [...NAMES.en, ...NAMES.sv, 'Prioritet', 'Id'];
const fieldName = (line: string) => FIELD.exec(line)?.[1].trim();
const isKnown = (line: string) => KNOWN.includes(fieldName(line) ?? '');
// What a reader would call the text of a card: no heading, field, blank line,
// rule, line that is only an HTML comment, or comment on the card.
const COMMENT = /^> - \*\*\d{4}-\d\d-\d\d \d\d:\d\d\S* [a-z][\w.-]*( \(.*\))?:\*\* \S/;
const isText = (line: string) => line.trim() !== '' && !isKnown(line) && !COMMENT.test(line) && !/^---+\s*$/.test(line) && !/^\s*<!--.*-->\s*$/.test(line);
const body = (block: string[]) => block.slice(1).filter(isText);
const fields = (block: string[]) => block.slice(1).filter(isKnown);
const inBlocks = (test: (block: string[]) => boolean) => (text: string) => blocks(text).filter(test).length;
const inBody = (re: RegExp) => inBlocks(b => body(b).some(l => re.test(l)));
const value = (name: string, re: RegExp) => count(new RegExp(`^- \\*\\*${name}:\\*\\* ${re.source}$`, 'u'));

const COLUMNS: [string, string][] = [
  ['Backlog', '📋'], ['Discovery', '💡'], ['Doing', '🚀'], ['Review', '👀'], ['Done', '✅'],
];

const FORMS: Record<string, (text: string) => number> = {
  // ── The file ──────────────────────────────────────────────────────────────
  'file: starts with an H1': t => Number(/^\ufeff?# \S/.test(t)),
  'file: starts with a column heading': t => Number(/^## \S/.test(t)),
  'file: prose between the H1 and the first column': t => Number(/\S/.test(t.split(/^## /m)[0].replace(/^\ufeff?# .*$/m, ''))),
  'file: a BOM': t => Number(t.startsWith('\ufeff')),
  'file: CRLF line endings': t => Number(t.includes('\r\n')),
  'file: ends without a newline': t => Number(t !== '' && !t.endsWith('\n')),
  'file: ends with exactly one newline': t => Number(/[^\n]\r?\n$/.test(t)),
  'file: ends with blank lines': t => Number(/\n\r?\n$/.test(t)),
  'file: a rule between columns': t => (t.match(/^---+\s*\n+## /gm) ?? []).length,
  'file: several blank lines in a row': t => (t.match(/\n\r?\n\r?\n/g) ?? []).length,

  // ── People and agents ─────────────────────────────────────────────────────
  'team: a person': count(/^- \*\*Person [a-z][\w.-]*:\*\* \S/),
  'team: an agent': count(/^- \*\*Agent [a-z][\w.-]*:\*\* \S/),
  'team: a name for a built-in one': count(/^- \*\*(Person human|Agent (code|chat|design)):\*\* \S/),
  'team: an id in upper case': count(/^- \*\*(Person|Agent) [A-Z]\w*:\*\*/),
  'team: a line in a comment': count(/^<!-- - \*\*(Person|Agent) /),
  'team: a line in a code block': t => (t.match(/^```\n- \*\*(Person|Agent) /gm) ?? []).length,
  'team: the same id twice': t => {
    const ids = lines(t).map(l => /^- \*\*(?:Person|Agent) (\S+):\*\*/.exec(l)?.[1]).filter(Boolean);
    return ids.length - new Set(ids).size;
  },
  'team: a card with somebody from the list': t => {
    const ids = lines(t).map(l => /^- \*\*(?:Person|Agent) (\S+):\*\*/.exec(l)?.[1]).filter(id => id && id !== 'human');
    return lines(t).filter(l => ids.some(id => l === `- **Assigned:** ${id}`)).length;
  },
  'team: a card with a name instead of the id': t => {
    const names = lines(t).map(l => /^- \*\*(?:Person|Agent) \S+:\*\* (.*)$/.exec(l)?.[1]).filter(Boolean);
    return lines(t).filter(l => names.some(name => l === `- **Assigned:** ${name}`)).length;
  },

  // ── Columns ───────────────────────────────────────────────────────────────
  ...Object.fromEntries(COLUMNS.flatMap(([name, emoji]) => [
    [`column: ${name}, plain`, count(new RegExp(`^## ${name}\\s*$`))],
    [`column: ${name}, with its emoji`, count(new RegExp(`^## ${emoji}\\ufe0f? ${name}`, 'u'))],
  ])),
  'column: Waiting, plain': count(/^## (Waiting|Pausat)/),
  'column: Waiting, with its emoji': count(/^## ⏸\ufe0f? /u),
  'column: Later, plain': count(/^## (Later|Framtid)/),
  'column: Later, with its emoji': count(/^## 🚀 (Later|Framtid)/u),
  'column: an older name for a built-in one': count(/^## (⏸\ufe0f? |🚀 )?(Pausat|Framtid)/u),
  'column: lower-case name of a built-in one': count(/^## (backlog|doing|review|done|waiting|later|discovery)\s*$/),
  'column: a custom name': count(/^## (?!(Backlog|Discovery|Doing|Review|Done|Waiting|Later|Pausat|Framtid)\b)[\p{Lu}]\p{Ll}/u),
  'column: a custom name with an emoji': count(/^## \p{Extended_Pictographic}\ufe0f? (?!(Backlog|Discovery|Doing|Review|Done|Waiting|Later|Pausat|Framtid))/u),
  'column: a name that may not take a built-in id': count(/^## (Done\.|Archive)\s*$/),
  'column: empty': t => (t.replace(/\r/g, '').match(/^## .*\n+(?=## |$(?![\s\S]))/gm) ?? []).length,
  'column: text above the first card': t => (t.match(/^## .*\r?\n(\r?\n)*(?!#|---|<!--|\s|$)/gm) ?? []).length,
  'column: a comment above the first card': t => (t.match(/^## .*\r?\n(\r?\n)*<!--/gm) ?? []).length,

  // ── Headings and sections ─────────────────────────────────────────────────
  'heading: ### card': inBlocks(b => b[0].startsWith('### ') && (fields(b).some(l => fieldName(l) !== 'Id') || body(b).length > 0)),
  'heading: #### card': inBlocks(b => b[0].startsWith('#### ')),
  'section: a heading with nothing under it': inBlocks(b => b.slice(1).every(l => l.trim() === '' || /^---+\s*$/.test(l))),
  'section: a heading with only an Id': inBlocks(b => body(b).length === 0 && fields(b).length === 1 && fieldName(fields(b)[0]) === 'Id'),
  'section: a heading with a comment under it': inBlocks(b => body(b).length === 0 && fields(b).every(l => fieldName(l) === 'Id') && b.some(l => /<!--/.test(l))),
  'heading: an emoji in the title': count(/^#{3,4} .*\p{Extended_Pictographic}/u),
  'heading: inline code in the title': count(/^#{3,4} .*`/),
  'heading: a colon or dash in the title': count(/^#{3,4} .*(: | – | - )/),
  'heading: markup in the title': count(/^#{3,4} .*(\*\*|<\w)/),

  // ── Bodies ────────────────────────────────────────────────────────────────
  'body: none, only fields': inBlocks(b => body(b).length === 0 && fields(b).some(l => fieldName(l) !== 'Id')),
  'body: one line': inBlocks(b => body(b).length === 1 && fields(b).length > 0),
  'body: several lines': inBlocks(b => body(b).length > 1),
  'body: text but no fields': inBlocks(b => body(b).length > 0 && fields(b).length === 0),
  'body: paragraphs with blank lines between': inBlocks(b => {
    const at = b.map((l, i) => (i > 0 && isText(l) ? i : -1)).filter(i => i > 0);
    return at.some((v, i) => i > 0 && v - at[i - 1] > 1 && b.slice(at[i - 1] + 1, v).every(l => l.trim() === ''));
  }),
  'body: a blank line after the heading': inBlocks(b => b.length > 2 && b[1].trim() === '' && b.slice(2).some(l => l.trim() !== '')),
  'body: a blank line before the fields': inBlocks(b => b.some((l, i) => i > 1 && isKnown(l) && b[i - 1].trim() === '' && b.slice(1, i).some(isText))),
  'body: text below the fields': inBlocks(b => { const f = b.findIndex(isKnown); return f > 0 && b.slice(f).some(isText); }),
  'body: a rule inside the card': inBlocks(b => b.slice(1).some((l, i) => /^---+\s*$/.test(l) && b.slice(i + 2).some(isText))),
  'body: a bullet list': inBody(/^[-*+] (?!\*\*[^*]+:\*\*)/),
  'body: only a bullet list': inBlocks(b => body(b).length > 0 && body(b).every(l => /^\s*[-*+] /.test(l))),
  'body: a nested list': inBody(/^\s+[-*+] /),
  'body: a numbered list': inBody(/^\d+\. /),
  'body: check boxes': inBody(/^- \[[ xX]\] /),
  'body: check boxes under one line of text': inBlocks(b => body(b).length > 1 && !/^\s*[-*+] /.test(body(b)[0]) && body(b).slice(1).every(l => /^\s*[-*+] \[[ xX]\] /.test(l))),
  'body: a fenced code block': inBody(/^```/),
  'body: a table': inBody(/^\|.*\|\s*$/),
  'body: a quote': inBody(/^> /),
  'body: bold in Markdown': inBody(/\*\*[^*:]+\*\*/),
  'body: inline code': inBody(/`[^`]+`/),
  'body: a tag inside inline code': inBody(/`[^`]*<\w[^`]*`/),
  'body: a Markdown link': inBody(/\[[^\]]+\]\([^)]+\)/),
  'body: a bare URL': inBody(/https?:\/\//),
  'body: a very long line': inBody(/^.{2000,}/),
  'body: indented text': inBody(/^\s{2,}\S/),
  'body: trailing spaces': inBlocks(b => b.slice(1).some(l => /\S[ \t]+$/.test(l.replace(/\r$/, '')))),
  'body: a tab': inBlocks(b => b.some(l => /\t/.test(l))),
  'body: a non-breaking space': count(/\u00a0/),
  'body: a zero-width character': count(/[\u200b-\u200d]/),
  'body: letters outside ASCII': inBody(/[^ -~\t]/),

  // ── HTML ──────────────────────────────────────────────────────────────────
  ...Object.fromEntries(['strong', 'em', 'u', 's', 'code', 'br', 'hr', 'ul', 'ol', 'li'].map(tag =>
    [`html: <${tag}>`, inBody(new RegExp(`<${tag}\\s*/?>`, 'i'))])),
  'html: a self-closing tag': inBody(/<\w+ ?\/>/),
  'html: a list inside a list': inBody(/<li>[^<]*<ul>/),
  'html: an entity': inBody(/&(\w+|#\d+);/),
  'html: a line that starts with an encoded # or -': inBody(/^&#(35|45);/),
  'html: a tag that is not allowed': inBody(/^[^`]*<(?!\/?(strong|em|u|s|code|br|hr|ul|ol|li)\b)[a-z]+[^`]*$/i),
  'comment: on one line': count(/^\s*<!--.*-->\s*$/),
  'comment: over several lines': t => (t.match(/<!--(?:(?!-->)[\s\S])*\n(?:(?!-->)[\s\S])*-->/g) ?? []).length,
  'comment: on the same line as text': count(/^(?!\s*<!--.*-->\s*$).*\S.*<!--.*-->|^\s*<!--.*-->\s*\S/),
  'comment: hides a field': t => (t.match(/<!--(?:(?!-->)[\s\S])*\*\*\w+:\*\*(?:(?!-->)[\s\S])*-->/g) ?? []).length,
  'comment: never closed': inBlocks(b => { const s = b.join('\n'); return s.lastIndexOf('<!--') > s.lastIndexOf('-->'); }),
  'comment: a lone arrow -->': inBlocks(b => { const s = b.join('\n'); return s.includes('-->') && !s.includes('<!--'); }),

  // ── Fields ────────────────────────────────────────────────────────────────
  ...Object.fromEntries([...NAMES.en, ...NAMES.sv].map(name => [`field: ${name}`, count(new RegExp(`^- \\*\\*${name}:\\*\\* \\S`, 'u'))])),
  ...Object.fromEntries(([['Value', ['high', 'medium', 'low']], ['Värde', ['hög', 'medel', 'låg']], ['Size', ['XS', 'S', 'M', 'L', 'XL']],
    ['Type', ['story', 'task', 'bug']], ['Assigned', ['human', 'code', 'chat', 'design']], ['Tilldelad', ['människa']]] as [string, string[]][])
    .flatMap(([name, words]) => words.map(w => [`field: ${name} is ${w}`, value(name, new RegExp(w))]))),
  'field: Prioritet, the older name for Value': count(/^- \*\*Prioritet:\*\*/),
  'field: a value with more text after it': count(/^- \*\*(Value|Värde|Size|Storlek):\*\* \S+\s+\S/),
  'field: a value in the wrong case': count(/^- \*\*(Value|Värde|Type|Typ):\*\* \p{Lu}/u),
  'field: a value that is not known': count(/^- \*\*(Type|Typ):\*\* (?!story|task|bug)\p{Ll}/u),
  'field: empty': count(/^- \*\*(Value|Size|Type|Assigned|Added|Planned|Started|Completed|Värde|Storlek|Typ|Planerad):\*\*\s*$/),
  'field: a date with a time': count(/^- \*\*(Started|Completed|Added|Startad|Klar|Tillagd):\*\* \d{4}-\d\d-\d\d[ T]\d\d:\d\d/),
  'field: a date with more text after it': count(/^- \*\*(Planned|Added|Started|Completed|Planerad):\*\* \d{4}-\d\d-\d\d\s+[^\d\s]/),
  'field: a date that is not a date': count(/^- \*\*(Planned|Planerad):\*\* (?!\d{4}-\d\d-\d\d)\S/),
  'field: a name of your own': count(/^- \*\*(?!(Value|Size|Type|Assigned|Added|Planned|Started|Completed|Värde|Storlek|Typ|Tilldelad|Tillagd|Planerad|Startad|Klar|Prioritet|Id)\s*:)[^:*]+:\*\*/),
  'field: the same field twice': inBlocks(b => { const n = fields(b).map(fieldName); return new Set(n).size < n.length; }),
  'field: the same field in both languages': inBlocks(b => {
    const n = fields(b).map(fieldName);
    return NAMES.en.some((en, i) => n.includes(en) && n.includes(NAMES.sv[i]));
  }),
  'field: English and Swedish on one card': inBlocks(b => {
    const n = fields(b).map(l => fieldName(l) as string);
    return n.some(x => NAMES.en.includes(x)) && n.some(x => NAMES.sv.includes(x));
  }),
  'field: another list marker': count(/^[*+] \*\*(Value|Size|Type|Planned|Värde|Storlek|Typ|Planerad):\*\*/),
  'field: a name in the wrong case': count(/^- \*\*(value|size|type|planned|värde|storlek|typ|planerad):\*\*/),
  'field: a space before the colon': count(/^- \*\*\w+ +:\*\*/),
  'field: indented': count(/^\s+- \*\*(Value|Size|Type|Added|Planned|Värde|Storlek|Typ|Tillagd|Id):\*\*/),
  'field: not in the usual order': inBlocks(b => {
    const rank = fields(b).map(l => { const n = fieldName(l) as string; return Math.max(NAMES.en.indexOf(n), NAMES.sv.indexOf(n)); }).filter(r => r >= 0);
    return rank.some((r, i) => i > 0 && r < rank[i - 1]);
  }),

  // ── Comments on a card ──
  'thread: a comment': count(/^> - \*\*\d{4}-\d\d-\d\d \d\d:\d\d [a-z]+:\*\* \S/),
  'thread: an edited comment': count(/^> - \*\*[^*(]+ \(edited \d{4}-\d\d-\d\d \d\d:\d\d [a-z]+\):\*\* \S/),
  'thread: two comments on one card': inBlocks(b => b.filter(l => COMMENT.test(l)).length > 1),
  'thread: a comment in a file with CRLF': t => (t.includes('\r\n') ? lines(t).filter(l => COMMENT.test(l)).length : 0),
  'thread: a time with seconds and a zone': count(/^> - \*\*\d{4}-\d\d-\d\d \d\d:\d\d:\d\d[+-]\d\d:\d\d /),
  'thread: an id with a dot': count(/^> - \*\*[\d-]+ [\d:+-]+ [a-z][\w-]*\./),
  'thread: a mark that is not known': count(/^> - \*\*[^*(]+ \([^)]*; pinned\):\*\*/),
  'thread: a quote that is not a comment': count(/^> - \*\*\d{4}-\d\d-\d\d \d\d:\d\d \p{Lu}\w+ \p{Lu}\w+:\*\*/u),

  // ── Ids ───────────────────────────────────────────────────────────────────
  'id: a UUID': count(/^- \*\*Id:\*\* [0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\s*$/),
  'id: a date and a title': count(/^- \*\*Id:\*\* \d{4}-\d\d-\d\d:\S+\s*$/),
  'id: a date, a title and a number': count(/^- \*\*Id:\*\* \d{4}-\d\d-\d\d:\S+(:|#|-)\d+\s*$/),
  'id: h: and a title': count(/^- \*\*Id:\*\* h:\S+\s*$/),
  'id: a column, legacy, a place and a title': count(/^- \*\*Id:\*\* [^\s:]+:legacy:\d+:\S+\s*$/),
  'id: something else': count(/^- \*\*Id:\*\* (?![0-9a-f]{8}-|\d{4}-\d\d-\d\d:|h:|[^\s:]+:legacy:)\S+\s*$/),
  'id: empty': count(/^- \*\*Id:\*\*\s*$/),
  'id: none': inBlocks(b => !fields(b).some(l => fieldName(l) === 'Id') && (fields(b).length > 0 || body(b).length > 0)),
  'id: above other fields': inBlocks(b => { const n = fields(b).map(fieldName); const i = n.indexOf('Id'); return i >= 0 && i < n.length - 1; }),
  'id: the same id on two cards': t => {
    const ids = lines(t).map(l => /^- \*\*Id:\*\* (\S+)\s*$/.exec(l)?.[1]).filter(Boolean);
    return ids.length - new Set(ids).size;
  },
};

const ARCHIVE_FORMS: Record<string, (text: string) => number> = {
  'archive: starts with an H1': FORMS['file: starts with an H1'],
  'archive: prose above the first month': FORMS['file: prose between the H1 and the first column'],
  'archive: a month': count(/^## \d{4}-\d\d\s*$/),
  'archive: a heading that is not a month': count(/^## (?!\d{4}-\d\d\s*$)\S/),
  'archive: months, newest first': t => {
    const m = lines(t).map(l => /^## (\d{4}-\d\d)/.exec(l)?.[1]).filter(Boolean) as string[];
    return Number(m.length > 1 && m.every((x, i) => i === 0 || x <= m[i - 1]));
  },
  'archive: a rule': count(/^---+\s*$/),
  'archive: ### entry': inBlocks(b => b[0].startsWith('### ')),
  'archive: #### entry': inBlocks(b => b[0].startsWith('#### ')),
  'archive: ##### or deeper': count(/^#{5,} /),
  'archive: a heading with nothing under it': FORMS['section: a heading with nothing under it'],
  'archive: entries with an Id': inBlocks(b => fields(b).some(l => fieldName(l) === 'Id')),
  'archive: entries without an Id': FORMS['id: none'],
  'archive: English fields': inBlocks(b => fields(b).some(l => NAMES.en.includes(fieldName(l) as string))),
  'archive: Swedish fields': inBlocks(b => fields(b).some(l => NAMES.sv.includes(fieldName(l) as string))),
  'archive: Prioritet': FORMS['field: Prioritet, the older name for Value'],
  'archive: a field of your own': FORMS['field: a name of your own'],
  'archive: one line of text': FORMS['body: one line'],
  'archive: several lines of text': FORMS['body: several lines'],
  'archive: a bullet list': FORMS['body: a bullet list'],
  'archive: a fenced code block': FORMS['body: a fenced code block'],
  'archive: a table': FORMS['body: a table'],
  'archive: HTML': inBody(/<(strong|em|br|ul|li|code)\b/),
  'archive: a tag that is not allowed': FORMS['html: a tag that is not allowed'],
  'archive: an entity': FORMS['html: an entity'],
  'archive: a line that starts with an encoded # or -': FORMS['html: a line that starts with an encoded # or -'],
  'archive: a comment': count(/<!--/),
  'archive: a comment on the card': count(COMMENT),
  'archive: ends without a newline': FORMS['file: ends without a newline'],
};

// ── How the parser must read them ───────────────────────────────────────────
//
// One letter per card, in the order of the file: `c` a card whose text can be
// edited, `m` a card with Markdown text, `h` a section heading. One line is also
// `m` when a write would have changed it: `<table>`, `<br/>`, a `<br>` at the end.
const EXPECTED: Record<string, string> = {
  orchard: 'backlog:cchc discovery:m doing:c review: waiting:c later:c done:c',
  lighthouse: 'backlog:chcc discovery: doing:c review:c waiting:c later:c done:c',
  workshop: 'backlog:mmmchm in-the-vice:m glue-drying:mhh doing: done:c',
  windows: 'backlog:ch doing:m review: done:',
  'rough-edges': 'backlog:cccccmcccmmmccc archive-column:c done-column:c done:c',
};

// The Swedish fields as the model must give them: value, size, type, assigned,
// added, planned, started, completed.
const LIGHTHOUSE: [string, ...(string | null)[]][] = [
  ['2029-05-02:repaint-the-tower', 'high', 'XL', 'story', 'human', '2029-05-02', '2029-06-15', null, null],
  ['h:visitors', null, null, null, null, null, null, null, null],
  ['2029-05-03:tickets-at-the-door', 'medium', 'M', 'story', 'design', '2029-05-03', null, null, null],
  ['2029-05-03:tickets-at-the-door-2', 'low', 'S', 'task', null, '2029-05-03', null, null, null],
  ['backlog:legacy:3:lamp-flickers-in-fog', 'high', 'XS', 'bug', 'code', '2029-04-28', null, '2029-05-04 08:15', null],
  ['logbook-1901', 'low', 'L', 'task', 'chat', '2029-03-11', null, '2029-04-01', null],
  ['2029-02-14:new-bell-rope', null, 'S', 'task', null, '2029-02-14', null, null, null],
  ['2028-10-10:rooms-for-the-night', null, null, 'story', null, '2028-10-10', null, null, null],
  ['2029-04-02:clean-the-lens', 'medium', 'S', 'task', 'human', '2029-04-02', null, '2029-04-05', '2029-04-05'],
];

// The comments as the model must give them: card, author, time, text, edited.
const COMMENTS: Record<string, string[][]> = {
  orchard: [
    ['2b8e7d6c-5a4f-4392-8170-6f5e4d3c2b1a', 'human', '2031-03-02 09:40', 'Print them on the old paper first.', '2031-03-02 09:41 human'],
    ['2b8e7d6c-5a4f-4392-8170-6f5e4d3c2b1a', 'code', '2031-03-01 16:05', '<code>getFullYear()</code> it is.<br>Ten receipts left to print.', ''],
  ],
  lighthouse: [],
  workshop: [],
  windows: [['b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e', 'chat', '2032-04-02 08:00', 'The line endings stay.', '']],
  'rough-edges': [['rough-4', 'gpt-5.2', '2033-01-05 10:15:30+01:00', 'Written by another tool.', '2033-01-05 10:20Z code_x']],
};

// The checklists as the model must give them: card, depth, done, text.
const CHECKLISTS: Record<string, [string, number, boolean, string][]> = {
  orchard: [
    ['Bees', 0, true, 'Find the beekeeper'],
    ['Bees', 0, false, 'Ask about swarms'],
    ['Bees', 1, false, 'and about winter feed'],
  ],
  lighthouse: [],
  workshop: [
    ['Bench with drawers', 0, true, 'Measure the vice'],
    ['Bench with drawers', 0, false, 'Draw the runners'],
    ['Bench with drawers', 0, false, 'Order the runners'],
  ],
  windows: [],
  'rough-edges': [],
};

// The people and agents that the lines give, without the built-in ones that have no name.
const TEAM: Record<string, string[]> = {
  orchard: ['person human Robin', 'person kim-berg Kim Berg', 'agent grok Grok 4.1'],
  lighthouse: [], workshop: [], windows: [],
  'rough-edges': ['agent bot Bot'],
};

// Who has the cards of the orchard. One line there has a name, and the model gives its id.
const ORCHARD_ASSIGNED = ['human', 'design', null, 'kim-berg', 'chat', 'code', 'grok', null, 'human'];

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const found = samplePlans();
const read = (paths: string[]) => paths.filter(p => existsSync(p)).map(p => readFileSync(p, 'utf8'));
const archiveOf = (path: string) => { try { return archivePath(path); } catch { return ''; } };
const plans = read(found.plans.map(p => p.path));
const archives = read(found.plans.map(p => archiveOf(p.path)));
const total = (check: (text: string) => number, texts: string[]) => texts.reduce((sum, t) => sum + check(t), 0);

if (process.argv.includes('--registered')) {
  const registered = loadConfig().projects.map(p => expandPath(p.path));
  if (registered.length === 0) { console.log('No projects are registered on this computer.'); process.exit(1); }
  const theirs = read(registered);
  const theirArchives = read(registered.map(archiveOf));
  console.log(`Read ${theirs.length} of ${registered.length} registered plans and ${theirArchives.length} archives.`);
  console.log('registered  made-up  shape');
  let missing = registered.length - theirs.length;
  for (const [forms, a, b] of [[FORMS, theirs, plans], [ARCHIVE_FORMS, theirArchives, archives]] as const) {
    for (const [name, check] of Object.entries(forms)) {
      const [n, m] = [total(check, a), total(check, b)];
      if (n > 0 && m === 0) missing++;
      console.log(`${String(n).padStart(10)}  ${String(m).padStart(7)}  ${name}${n > 0 && m === 0 ? '   MISSING from the made-up plans' : ''}`);
    }
  }
  console.log(missing ? `\n${missing} problem(s).` : '\nEvery shape in the registered plans exists in the made-up plans.');
  process.exit(missing ? 1 : 0);
}

// 1. Every shape exists.
for (const [name, check] of Object.entries(FORMS)) eq(total(check, plans) > 0, true, `shape in the made-up plans – ${name}`);
for (const [name, check] of Object.entries(ARCHIVE_FORMS)) eq(total(check, archives) > 0, true, `shape in the made-up archives – ${name}`);
// Git must not rewrite the line endings (.gitattributes).
eq(found.plans.filter(p => read([p.path]).some(t => t.includes('\r\n'))).map(p => p.name), ['windows'], 'only the Windows plan has CRLF');

// 2. The parser reads them as intended.
eq(found.error, null, 'the made-up plans are all there');
eq(found.plans.map(p => p.name).sort(), Object.keys(EXPECTED).sort(), 'every plan has an expectation');
for (const p of found.plans) {
  let plan: Plan;
  try { plan = parsePlan(readFileSync(p.path, 'utf8')); } catch (e) { eq(e.message, null, `${p.name}: can be read`); continue; }
  const got = plan.columns.map(c => `${c.id}:${c.cards.map(k => (k.isHeader ? 'h' : k.markdown !== null ? 'm' : 'c')).join('')}`).join(' ');
  eq(got, EXPECTED[p.name], `${p.name}: columns and kinds of cards`);
  eq(plan.columns.flatMap(c => c.cards).flatMap(k => k.comments.map(m => [k.id, m.author, m.at, m.text, m.edited ? `${m.edited.at} ${m.edited.author}` : ''])),
    COMMENTS[p.name], `${p.name}: comments`);
  eq(plan.columns.flatMap(c => c.cards).flatMap(k => k.checklist.map(i => [k.title, i.depth, i.done, i.text])), CHECKLISTS[p.name], `${p.name}: checklists`);
  eq(plan.team.filter(m => m.name !== null).map(m => `${m.kind} ${m.id} ${m.name}`), TEAM[p.name], `${p.name}: people and agents`);
  if (p.name === 'orchard') eq(plan.columns.flatMap(c => c.cards).map(k => k.assigned), ORCHARD_ASSIGNED, 'orchard: who has the cards');
  if (p.name !== 'lighthouse') continue;
  eq(plan.columns.flatMap(c => c.cards).map(k => [k.id, k.priority, k.size, k.type, k.assigned, k.added, k.planned, k.started, k.done]), LIGHTHOUSE,
    'lighthouse: Swedish fields are read as the English ones');
}

// 3. A missing or unknown folder is an error.
const dir = mkdtempSync(join(tmpdir(), 'wahss-test-plans-'));
try {
  const copy = join(dir, 'plans');
  cpSync(SAMPLE_PLANS_DIR, copy, { recursive: true });
  eq(samplePlans(copy).error, null, 'CONTROL: a full copy is fine');
  renameSync(join(copy, 'orchard'), join(copy, 'orchard-2'));
  const wrong = samplePlans(copy).error ?? '';
  eq([/orchard\b/.test(wrong), /orchard-2/.test(wrong)], [true, true], 'a missing folder and an unknown one are both named');
  renameSync(join(copy, 'orchard-2'), join(copy, 'orchard'));
  writeFileSync(join(copy, 'orchard', 'PLAN.md'), '');
  eq(/orchard/.test(samplePlans(copy).error ?? ''), true, 'an empty plan is an error');
  eq(samplePlans(resolve(dir, 'nowhere')).error !== null, true, 'no folder at all is an error');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\ntest-plans-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
