// Proves docs/format.md, the description of PLAN.md and PLAN-ARCHIVE.md for people
// outside the project. What the page says must be what the code does.
//
//   1. Every example in the page has an expectation here, written by hand, and
//      is read by the parser without warnings. An example without one is an error.
//   2. The tables in the page are compared with the code's own lists.
//   3. The statements in the text, one group per section of the page: first
//      against the parser and the write core, last against a running server.
//
// What the page says about comments (the lines that start with `> - **`) is
// checked when server/card-comments.ts exists. Until then it is SKIPPED, by name.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicDoc } from '../tools/package/public-docs.ts';
import { DONE_KEEP_CHOICES, DONE_ARCHIVE_LIMIT, parseArchiveHeadings } from './board-rules.ts';
import { normalizeColumnId, resolveColumn } from './columns.ts';
import { FIELD_ORDER, VALID_ASSIGNED, VALID_PRIORITIES, VALID_SIZES, VALID_TYPES, translateFieldLine } from './fields.ts';
import { ALLOWED_HTML_TAGS } from './html-sanitize.ts';
import { parsePlan, serializePlan } from './parser.ts';
import { readTeam } from './team.ts';
import type { Card, Plan } from './parser.ts';
import { patchCardCore } from './patch-core.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC = readFileSync(publicDoc('docs/format.md'), 'utf8');

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const cards = (plan: Plan) => plan.columns.flatMap(c => c.cards);
const kind = (c: Card) => (c.isHeader ? 'heading' : c.markdown !== null ? 'markdown' : 'card');
const write = (plan: Plan) => serializePlan(plan, plan.columns);
/** One card in Backlog, without the lines being touched. */
const one = (...lines: string[]) => cards(parsePlan(['## Backlog', '', ...lines, ''].join('\n')))[0];
const parseError = (text: string): string => { try { parsePlan(text); return ''; } catch (e) { return (e as Error).message; } };
/** The file after a change to one card, as the board, wahss and the API make it. */
function patched(text: string, id: string, body: Record<string, unknown>): string {
  const parsed = parsePlan(text);
  const r = patchCardCore({
    team: readTeam(), parsed, cardId: id, foundCard: cards(parsed).find(c => c.id === id) as Card, body, projectName: 'T',
    deps: { columnNotFoundMsg: () => ({ error: 'no column' }), sectionNotFoundMsg: () => 'no section' },
  });
  return 'status' in r ? `${r.status}` : r.out;
}

// ── 1. The examples ─────────────────────────────────────────────────────────

const examples = new Map([...SPEC.matchAll(/^<!-- example: ([\w-]+) -->\n(`{3,})markdown\n([\s\S]*?)\n\2$/gm)].map(m => [m[1], `${m[3]}\n`]));
eq([...examples.keys()], ['complete', 'sections', 'one-line', 'markdown', 'checklist', 'comments', 'archive'], 'examples: the page has these, and no other');
eq((SPEC.match(/<!-- example:/g) ?? []).length, examples.size, 'examples: every marker is followed by a block');
const example = (name: string) => examples.get(name) ?? '';
/** An example that shows cards without a column is read as the content of Backlog. */
const asPlan = (text: string) => (/^## /m.test(text) ? text : `## Backlog\n\n${text}`);

const EXPECTED: Record<string, string[]> = {
  complete: [
    'backlog card Remember the last brew time', 'backlog heading Ideas', 'backlog markdown Pour-over mode',
    'doing card The alarm is silent when the screen is locked', 'done card Choose the alarm sound',
  ],
  sections: [
    'backlog heading Before the release', 'backlog card Write the release notes', 'backlog markdown Check the links',
    'backlog card Update the screenshots', 'backlog heading After the release',
  ],
  'one-line': ['backlog card Print the recipe'],
  markdown: ['backlog markdown Rounding is wrong for 0.5'],
  checklist: ['backlog card Release the new timer'],
};
for (const [name, expected] of Object.entries(EXPECTED)) {
  const text = asPlan(example(name));
  const plan = parsePlan(text);
  eq(cards(plan).map(c => `${c.columnId} ${kind(c)} ${c.title}`), expected, `example ${name}: columns and cards`);
  eq(cards(plan).flatMap(c => c.warnings), [], `example ${name}: no warnings`);
  eq(write(plan), text, `example ${name}: written back byte for byte`);
}
{
  const plan = parsePlan(example('complete'));
  eq(plan.columns.map(c => `${c.id}${c.custom ? ' (own)' : ''}`), ['backlog', 'doing', 'testing-on-phones (own)', 'done'], 'example complete: four columns, one of them its own');
  const [first] = cards(plan);
  eq([first.priority, first.size, first.type, first.added, first.id], ['high', 'S', 'story', '2030-03-01', '5b0f7f0e-6d0f-4c1b-9d8c-2f3f6a1f0c11'], 'example complete: the fields of the first card');
  eq(cards(parsePlan(asPlan(example('markdown'))))[0].markdown, example('markdown').split('\n').slice(1, -2).join('\n'), 'example markdown: shown exactly as written');
}
eq(parseArchiveHeadings(example('archive')).map(h => `${h.type} ${h.text}`), ['section 2030-03', 'card Choose the alarm sound', 'section 2030-02', 'card Start and stop'], 'example archive: months and cards');

// ── 2. The tables ───────────────────────────────────────────────────────────

// Without the examples: they contain headings of their own.
const PROSE = SPEC.replace(/^(`{3,})markdown\n[\s\S]*?\n\1$/gm, '');
const section = (title: string) => PROSE.split(/^(?=##+ )/m).find(s => s.replace(/^#+ /, '').startsWith(`${title}\n`)) ?? '';
const rows = (title: string) => section(title).split('\n').filter(l => /^\|/.test(l)).slice(2).map(l => l.split('|').slice(1, -1).map(c => c.trim()));
const code = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map(m => m[1]);

const ids = rows('Column ids').map(r => [code(r[0])[0], code(r[1])[0]]);
eq(ids.length, 6, 'column ids: the table is found');
for (const [heading, id] of ids) eq(resolveColumn(heading.slice(3)).id, id, `column ids: ${heading}`);
eq(ids.slice(-2).map(([h]) => resolveColumn(h.slice(3)).custom), [true, true], 'column ids: Done. and Archive are columns of your own');

const builtIn = rows('Columns').map(r => r[0]);
eq(builtIn, ['Discovery', 'Backlog', 'Doing', 'Review', 'Done', 'Waiting', 'Later'], 'columns: the seven built-in names');
for (const name of builtIn) eq([name, name.toUpperCase(), name.toLowerCase()].map(n => resolveColumn(n)).map(c => [c.id, c.custom]), Array(3).fill([name.toLowerCase(), false]), `columns: ${name} in any case`);

eq(rows('Cards and section headings').map(r => `${r[1] === 'a section heading' ? 'heading' : 'card'} ${r[0]}`),
  cards(parsePlan(asPlan(example('sections')))).map(c => `${c.isHeader ? 'heading' : 'card'} ${c.title}`), 'section headings: the table is what the parser says');

const fieldRows = new Map(rows('Fields').map(r => [code(r[0])[0], r]));
eq([...fieldRows.keys()], [...FIELD_ORDER, 'Id'], 'fields: every field, in the order the server writes them');
const values = (name: string) => code(fieldRows.get(name)?.[1] ?? '');
eq([values('Value'), values('Size').map(v => v.toLowerCase()), values('Type'), values('Assigned')], [VALID_PRIORITIES, VALID_SIZES, VALID_TYPES, VALID_ASSIGNED], 'fields: the values');
eq([...fieldRows].filter(([, r]) => r[3] === 'The server').map(([n]) => n), ['Added', 'Started', 'Completed', 'Id'], 'fields: the four that the server sets');

const tags = code(section('The text of a card').split('\n').find(l => l.startsWith('`<br>`')) ?? '').map(t => t.slice(1, -1));
eq([...tags].sort(), [...ALLOWED_HTML_TAGS].sort(), 'text: the allowed tags');

const swedish = rows('Older Swedish names').map(r => [code(r[0]), code(r[1])]);
eq(swedish.length, 10, 'Swedish: the table is found');
for (const [sv, en] of swedish) {
  if (/^\p{Lu}/u.test(sv[0])) eq(translateFieldLine(`- **${sv[0]}:** x`), `- **${en[0]}:** x`, `Swedish: ${sv[0]}`);
  else {
    const field = en[0] === 'human' ? 'Assigned' : 'Value';
    eq(sv.map(w => translateFieldLine(`- **${field}:** ${w}`)), en.map(w => `- **${field}:** ${w}`), `Swedish: ${sv.join(', ')}`);
  }
}
eq(swedish.map(([, en]) => en[0]).slice(0, 8), FIELD_ORDER, 'Swedish: every field');
eq(section('The archive').includes(`keeps the ${DONE_ARCHIVE_LIMIT} cards`) && section('The archive').includes('5, 10, 20 or 50'), true, 'archive: the numbers in the text');
eq([...DONE_KEEP_CHOICES], [5, 10, 20, 50], 'archive: the choices');

// ── 3. The statements ───────────────────────────────────────────────────────

// Columns
eq(parsePlan('## B\n##C\n ## D\n# E\n## A\n').columns.map(c => c.name), ['B', 'A'], 'columns: "## " first on the line, in the order of the file');
eq(['Next up!', 'NEXT UP', 'next-up'].map(normalizeColumnId), Array(3).fill('next-up'), 'column ids: a name and an id both point to the column');
eq(['pausat', 'framtid'].map(id => resolveColumn(id === 'pausat' ? 'Pausat!' : 'Framtid!').id), ['pausat-column', 'framtid-column'], 'column ids: the older ids are taken');
for (const [text, id] of [['## C++\n\n## X\n\n## C#\n', 'c'], ['## Ready\n\n## X\n\n## 🎯 Ready\n', 'ready'], ['## Done\n\n## X\n\n## done\n', 'Done']]) {
  const message = parseError(text);
  eq([message.includes('1'), message.includes('5'), message.includes(id)], [true, true, true], `columns: two headings with one id name both lines (${id})`);
}

// Cards and section headings
eq(kind(one('### T', '- **Files:** a.ts')), 'markdown', 'cards: a field with another name is text');
eq([one('### T').isHeader, one('#### T').isHeader, one('### T', '- **Size:** S').isHeader, one('### T', 'x').isHeader], [true, false, false, false], 'cards: only a bare ### is a section heading');
eq(cards(parsePlan('## Backlog\n\n### T\n##### Deeper\n')).map(c => [c.title, c.description]), [['T', '##### Deeper']], 'cards: ##### is text');
{
  const text = '## Backlog\n\n### Section\n\n#### Sub\n- **Id:** a:1\n\n## Next\n\n## Doing\n';
  eq(patched(text, 'a:1', { column: 'next' }).includes('\n### Sub\n'), true, 'cards: a moved #### becomes ### where no section heading stands above it');
  eq(patched('## Backlog\n\n### Section\n\n#### Sub\n- **Id:** a:1\n\n#### Other\n- **Id:** a:2\n', 'a:1', { title: 'New' }).includes('\n#### New\n'), true, 'cards: CONTROL a #### that stays is still ####');
}

// Text
eq(kind(one('### T', 'One line', '- **Files:** a.ts')), 'card', 'text: one line can be edited, also beside a field of another name');
eq(kind(one('### T', 'One <!-- a --> line', '', '### Next')), 'markdown', 'text: a line with an HTML comment beside the text is shown as it is');
eq(kind(one('### T', 'Map<K,V>')), 'markdown', 'text: a line with another tag is shown as it is');
{
  const text = '## Backlog\n\n### T\n- one\n- two\n- **Id:** a:1\n';
  eq(patched(text, 'a:1', { description: 'x' }), '400', 'text: several lines are never replaced');
  eq(patched(text, 'a:1', { prependBody: 'First', appendBody: 'Last' }), '## Backlog\n\n### T\nFirst\n\n- one\n- two\n\nLast\n- **Id:** a:1\n', 'text: a paragraph before and after');
  const single = '## Backlog\n\n### T\nOld\n- **Id:** a:1\n';
  eq([patched(single, 'a:1', { description: '<table>' }), patched(single, 'a:1', { title: 'A <b>title</b>' })], ['400', '400'], 'text: another tag is refused, and so is any tag in a title');
  eq(patched(single, 'a:1', { description: '`<table>`' }).includes('table'), true, 'text: a tag in backticks is accepted');
  for (const [body, line] of [['### A', '&#35;## A'], ['## A', '&#35;# A'], ['---', '&#45;--'], ['- **Type:** bug', '&#45; **Type:** bug']]) {
    const out = patched(single, 'a:1', { description: body });
    eq([out.includes(`\n${line}\n`), cards(parsePlan(out))[0].description, cards(parsePlan(out)).length], [true, body, 1], `text: "${body}" is encoded in the file and read back as written`);
  }
}

// Checklists
{
  const items = (...lines: string[]) => one('### T', ...lines).checklist.map(i => `${i.depth}${i.done ? 'x' : '-'} ${i.text}`);
  eq(cards(parsePlan(asPlan(example('checklist'))))[0].checklist.map(i => [i.text, i.done, i.depth]), [['Test it on two phones', true, 0], ['Write the release notes', false, 0], ['Pictures', false, 1]], 'checklists: the example');
  eq(items('- [ ] a', '* [x] b', '+ [X] c', '1. [ ] d', '1) [ ] e'), ['0- a', '0x b', '0x c', '0- d', '0- e'], 'checklists: every list mark and both ways to tick');
  eq([items('One', '', 'Two', '- [ ] a', 'Three'), kind(one('### T', 'One', '- [ ] a')), kind(one('### T', '- [ ] a')), kind(one('### T', '- [ ] a', 'One'))], [['0- a'], 'card', 'card', 'markdown'], 'checklists: anywhere in the card');
  eq(items('- [ ] ', '> - [ ] a', '<!-- - [ ] b -->', '- [ ] c <!-- d -->', '```', '- [ ] e', '```'), [], 'checklists: lines that are not items');
  eq(one('### T', '  - **Type:** bug').type, 'bug', 'fields: can be indented');
  eq(patched('## Backlog\n\n### T\nOld\n- [ ] a\n- **Id:** a:1\n', 'a:1', { description: 'New' }), '## Backlog\n\n### T\nNew\n- [ ] a\n- **Id:** a:1\n', 'checklists: a new text leaves the items');
}

// Fields
{
  const c = one('### T', '- **Type:** BUG', 'Text', '- **Value:** High', '- **Size:** xl');
  eq([c.type?.toLowerCase(), c.priority, c.size?.toLowerCase(), c.warnings], ['bug', 'high', 'xl', []], 'fields: anywhere in the card, in upper or lower case');
  eq(one('### T', '- **Type:** chore').warnings.length, 1, 'fields: a value outside the table gives a warning');
  eq(one('### T', '- **Added:** about May', '- **Started:** then', '- **Completed:** later').warnings, [], 'fields: Added, Started and Completed are not checked');
  eq(one('### T', '- **Planned:** 2030-02-30').warnings.length, 1, 'fields: Planned must be a real date');
  for (const line of ['* **Planned:** 2030-01-01', '- **planned:** 2030-01-01']) eq([one('### T', line).planned, one('### T', line).warnings.length], [null, 1], `fields: "${line}" is not read and gives a warning`);
  const twice = '## Backlog\n\n### T\n- **Size:** S\n- **Size:** L\n- **Id:** a:1\n';
  eq([cards(parsePlan(twice))[0].size, cards(parsePlan(twice))[0].warnings.length, patched(twice, 'a:1', { size: 'M' })], ['L', 1, '400'], 'fields: the same field twice');
  eq(patched('## Backlog\n\n### T\n- **Type:** bug\n- **Added:** 2030-01-01\n- **Id:** a:1\n', 'a:1', { planned: '2030-01-02' }).split('\n').slice(3, 7),
    ['- **Type:** bug', '- **Added:** 2030-01-01', '- **Planned:** 2030-01-02', '- **Id:** a:1'], 'fields: a new one goes to its place');
  eq(patched('## Backlog\n\n### T\n- **Id:** a:1\n- **Type:** bug\n- **Value:** low\n', 'a:1', { value: 'high' }).split('\n').slice(3, 6),
    ['- **Id:** a:1', '- **Type:** bug', '- **Value:** high'], 'fields: the ones that are there are not moved');
}

// Ids
{
  const two = parsePlan('## Backlog\n\n### A\nx\n- **Id:** a:1\n\n### B\ny\n- **Id:** a:1\n');
  eq(cards(two).map(c => [c.id === 'a:1', c.warnings.length]), [[true, 0], [false, 1]], 'ids: the first card keeps an id that is used twice');
  eq([one('### By hand', 'x').id !== '', one('### By hand', 'x').warnings], [true, []], 'ids: a card without an id works');
}

// What the board does not show
{
  const text = '# T\nIntro\n\n## Backlog\nAbout this column.\n\n### A\nx\n<!-- - **Size:** S -->\n---\n- **Id:** a:1\n\n<!-- tail -->\n---\n\n## Doing\n\n## Next\n';
  const plan = parsePlan(text);
  eq([cards(plan).length, cards(plan)[0].size, cards(plan)[0].description], [1, null, 'x'], 'not shown: text outside cards, HTML comments and ---');
  eq(write(plan), text, 'not shown: all of it stays in the file');
  eq(patched(text, 'a:1', { column: 'next' }), '# T\nIntro\n\n## Backlog\nAbout this column.\n\n<!-- tail -->\n---\n\n## Doing\n\n## Next\n\n### A\nx\n<!-- - **Size:** S -->\n---\n- **Id:** a:1\n',
    'never changed: a moved card takes its lines with it, and what stands last in the column stays');
}

// What is never changed
{
  const text = '# T\n\n## Backlog\n\n### A  \n\nText with a trailing space \n<!-- note -->\n- **Own:**   x\n- **Size:** S\n- **Id:** a:1\n\n\n### B\n- **Id:** a:2\n- **Type:** bug\n';
  const differs = (out: string) => { const [a, b] = [text.split('\n'), out.split('\n')]; return a.length === b.length ? a.flatMap((l, i) => (l === b[i] ? [] : [b[i]])) : ['another number of lines']; };
  eq(differs(patched(text, 'a:1', { title: 'New' })), ['### New'], 'never changed: a title changes its own line');
  eq(differs(patched(text, 'a:1', { size: 'M' })), ['- **Size:** M'], 'never changed: a field changes its own line');
  eq(differs(patched(text, 'a:1', { description: 'New' })), ['New'], 'never changed: a text on one line changes its own line');
  eq(patched(text, 'a:1', { size: '' }), text.replace('- **Size:** S\n', ''), 'never changed: clearing a field removes its line');
  eq(patched(text, 'a:1', { type: 'task' }), text.replace('- **Size:** S\n', '- **Size:** S\n- **Type:** task\n'), 'never changed: a new field adds a line');
  eq(write(parsePlan('## Backlog\r\n\r\n### A\r\nx')), '## Backlog\n\n### A\nx\n', 'normalized: CRLF and a missing line break at the end');
  eq(write(parsePlan('## 📋 Backlog\n\n### A\n- **Typ:** bug\n- **Värde:** hög\n')), '## 📋 Backlog\n\n### A\n- **Type:** bug\n- **Value:** high\n', 'normalized: Swedish fields, but not the heading');
}

// Older Swedish names
eq(['Pausat', 'Pausat / under utredning', 'Framtid', 'Framtid (väntar på beslut/data)', '📋 Backlog'].map(n => resolveColumn(n).id), ['waiting', 'waiting', 'later', 'later', 'backlog'], 'Swedish: the older column headings');
eq(patched('## Backlog\n\n### A\n- **Prioritet:** låg\n- **Id:** a:1\n', 'a:1', { value: 'high' }).includes('Prioritet'), false, 'Swedish: Prioritet is replaced when the value is changed');
eq(one('### A', '- **Prioritet:** låg').priority, 'low', 'Swedish: Prioritet is read');

// Known limits
{
  const fenced = (line: string) => parsePlan(`## Backlog\n\n### A\n\`\`\`\n${line}\n\`\`\`\n`);
  eq([fenced('## Setup').columns.length, cards(fenced('### Setup')).length, cards(fenced('- **Size:** S'))[0].size], [2, 2, 'S'], 'limits: structure in a code block counts');
  eq([fenced(' ## Setup').columns.length, cards(fenced(' ### Setup')).length], [1, 1], 'limits: an indented line does not');
  eq(parsePlan('## Backlog\n<!--\n## Hidden\n-->\n').columns.length, 2, 'limits: a column heading in an HTML comment counts');
  const open = parsePlan('## Backlog\n\n### A\nx\n<!-- open\n- **Size:** S\n\n### B\n- **Size:** M\n');
  eq(cards(open).map(c => [c.size, c.warnings.length]), [[null, 1], ['M', 0]], 'limits: a comment that is never closed hides the rest of its card only');
  eq(parsePlan('Backlog\n---\n\n## Doing (this week)\n').columns.map(c => [c.id, c.custom]), [['doing-this-week', true]], 'limits: underlined headings, and text after a name');
}

// Comments
const COMMENTS = join(HERE, 'card-comments.ts');
if (!existsSync(COMMENTS)) console.log('SKIPPED  comments: server/card-comments.ts does not exist yet');
else {
  const { readComment } = await import(COMMENTS);
  const text = asPlan(example('comments'));
  const [card] = cards(parsePlan(text)) as (Card & { comments: { at: string; author: string; text: string; edited?: unknown; }[]; })[];
  eq([kind(card), card.description, card.type, card.warnings], ['card', 'It should start at the time used last.', 'story', []], 'comments: not part of the text');
  eq(card.comments.map(c => [c.at, c.author, c.text, c.edited ?? null]), [
    ['2030-03-04 14:05', 'human', 'Good. Also after a restart?', { at: '2030-03-04 14:09', author: 'human' }],
    ['2030-03-04 09:00', 'code', 'The time is saved now.<br>The test is not written yet.', null],
  ], 'comments: the parts, in the order of the lines');
  eq(write(parsePlan(text)), text, 'comments: written back byte for byte');
  const stamp = '2030-03-04 14:05';
  eq([`${stamp} Robin B`, `${stamp} Anna`, `${stamp} ${'a'.repeat(33)}`, `${stamp} 1a`, stamp].map(h => readComment(`> - **${h}:** Hi`)), Array(5).fill(null), 'comments: an ordinary quote is not one');
  eq([`${stamp} a-1`, `${stamp} ${'a'.repeat(32)}`, `${stamp} code (pinned)`].map(h => readComment(`> - **${h}:** Hi`)?.text), ['Hi', 'Hi', 'Hi'], 'comments: an author id, and a mark that is not known');
  eq(one('### T', `> - **${stamp} code:** Hi`).isHeader, false, 'comments: a ### with only a comment is a card');
  const id = card.id;
  const added = patched(text, id, { title: 'New', size: 'S', description: 'Other' });
  eq(added.split('\n').filter(l => l.startsWith('> ')), text.split('\n').filter(l => l.startsWith('> ')), 'comments: other changes leave them as they are');
  eq(cards(parsePlan('## Backlog\n\n### A\n```\n' + `> - **${stamp} code:** Hi` + '\n```\n'))[0].markdown?.includes('Hi'), false, 'comments: counts in a code block too');
}

// ── The server ──────────────────────────────────────────────────────────────

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wahss-format-')));
let server: ChildProcess | null = null;
try {
  const port = await new Promise<number>(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const n = (s.address() as AddressInfo).port; s.close(() => r(n)); }); });
  const url = `http://127.0.0.1:${port}`;
  const done = (n: number) => Array.from({ length: n }, (_, i) => `### Done ${i + 1}\n- **Id:** d:${i + 1}\n- **Type:** task\n`).join('\n');
  const project = (name: string, plan: string, archive?: string) => {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'PLAN.md'), plan);
    if (archive) writeFileSync(join(dir, name, 'PLAN-ARCHIVE.md'), archive);
    return { name, path: join(dir, name, 'PLAN.md') };
  };
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  // Thirteen cards, and the last three were finished in two different months. The
  // archive already has a card from this month and one from an earlier month.
  const finished = (n: number) => ['2030-03-31', '2030-04-01'][n === 13 ? 0 : 1];
  const overTwo = `## Backlog\n\n### Move me\nText.\n- **Id:** b:1\n\n## Doing\n\n## Done\n\n${Array.from({ length: 13 }, (_, i) => `### Done ${i + 1}\n- **Id:** d:${i + 1}\n- **Done:** ${finished(i + 1)}\n`).join('\n')}`;
  const twoMonths = `# T – Archive\n\n---\n\n## ${month}\n\n### Archived before\nx\n\n## 2020-01\n\n### Old\nx\n`;
  const projects = [
    project('two-change', overTwo, twoMonths),
    project('two-layout', overTwo, twoMonths),
    project('two-batch', overTwo, twoMonths),
    project('trim', `## Backlog\n\n### Move me\nText.\n- **Id:** b:1\n\n### Drop me\n- **Id:** b:2\n- **Type:** bug\n\n## Doing\n\n## Done\n\n### Kept heading\n\n${done(12)}`, example('archive')),
    project('own', '# T\n\n## Next\n\n### Heading\n\n### A\nx\n- **Id:** a:1\n\n## Testing\nText here.\n\n## Doing\n\n### Under way\n- **Id:** a:2\n- **Type:** task\n- **Started:** 2030-01-01\n\n## Done\n'),
    project('broken', '## C++\n\n## C#\n'),
  ];
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects }));
  server = spawn(process.execPath, [resolve(HERE, 'index.ts')], {
    env: { ...process.env, HOME: dir, PORT: String(port), WAHSS_CONFIG: join(dir, 'config.json'), WAHSS_STATE_DIR: join(dir, 'state'), XPC_SERVICE_NAME: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [server.stdout, server.stderr]) stream?.on('data', d => { log += d; });
  const end = Date.now() + 120_000;
  while (!(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) {
    if (Date.now() > end || server.exitCode !== null) throw new Error(`the server did not start: ${log}`);
    await new Promise<void>(r => setTimeout(r, 100));
  }
  const call = async (method: string, path: string, body?: object) => {
    const r = await fetch(`${url}/api/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json() as any };
  };
  const file = (name: string, f = 'PLAN.md') => readFileSync(join(dir, name, f), 'utf8');
  const titles = (name: string, column: string) => parsePlan(file(name)).columns.find(c => c.id === column)?.cards.map(c => c.title);

  // Done is trimmed at the next write, from the bottom, without the card that was just moved.
  const before = file('trim');
  await call('GET', 'board/trim');
  eq(file('trim') === before, true, 'server: reading never changes the file');
  await call('PATCH', 'cards/trim/b%3A1', { column: 'done', position: 99 });
  eq(titles('trim', 'done'), ['Kept heading', ...Array.from({ length: 10 }, (_, i) => `Done ${i + 1}`), 'Move me'], 'archive: Done keeps ten cards, the heading, and the card that was moved');
  const archived = file('trim', 'PLAN-ARCHIVE.md');
  eq(parseArchiveHeadings(archived).map(h => h.text), [month, 'Done 11', 'Done 12', '2030-03', 'Choose the alarm sound', '2030-02', 'Start and stop'], 'archive: the newest month and card first');
  eq(archived.includes('### Done 12\n- **Id:** d:12\n- **Type:** task\n'), true, 'archive: the lines are moved as they are');
  await call('POST', 'cards/trim/b%3A2/archive', {});
  const noted = parseArchiveHeadings(file('trim', 'PLAN-ARCHIVE.md'))[1].text;
  eq([noted.startsWith('Drop me ('), noted.includes('Backlog')], [true, true], 'archive: a card from another column than Done gets a note');

  // The same order from every way into the archive, and above what is there.
  const layout = (await call('GET', 'board/two-layout')).data;
  const answers = {
    'two-change': await call('PATCH', 'cards/two-change/b%3A1', { title: 'Moved', column: 'done' }),
    'two-layout': await call('PUT', 'board/two-layout', { mtime: layout.mtime, columns: layout.columns.map((c: any) => ({ id: c.id, cards: c.cards.map((k: any) => ({ id: k.id })) })) }),
    'two-batch': await call('POST', 'apply/two-batch', { ops: [{ op: 'move', id: 'b:1', column: 'done' }] }),
  };
  for (const [name, r] of Object.entries(answers)) {
    eq([r.status, r.data.archived?.map((a: any) => a.title), parseArchiveHeadings(file(name, 'PLAN-ARCHIVE.md')).map(h => h.text)],
      [200, ['Done 11', 'Done 12', 'Done 13'], [month, 'Done 11', 'Done 12', 'Done 13', 'Archived before', '2020-01', 'Old']], `archive: ${name}, the newest card first`);
  }

  // Columns
  const created = await call('POST', 'cards/own', { title: 'New' });
  eq([created.status, titles('own', 'next')], [200, ['New', 'Heading', 'A']], 'columns: without a Backlog the first column is used, before the first section heading');
  await call('POST', 'cards/own', { title: 'Now', column: 'doing' });
  eq([titles('own', 'doing'), /### Now\n- \*\*Added:\*\* \S+\n- \*\*Started:\*\* \d{4}-\d\d-\d\d\n- \*\*Id:\*\* [0-9a-f-]{36}\n/.test(file('own'))], [['Now', 'Under way'], true], 'columns: Doing takes a card at the top and writes Started, and the id is a UUID');
  await call('PATCH', 'cards/own/a%3A2', { column: 'done' });
  eq(/### Under way\n(- .*\n)*- \*\*Completed:\*\*/.test(file('own')), true, 'columns: Done writes Completed');
  await call('PATCH', 'cards/own/a%3A2', { column: 'doing' });
  eq([/### Under way\n(- .*\n)*- \*\*Completed:\*\*/.test(file('own')), file('own').includes('- **Started:** 2030-01-01')], [false, true], 'columns: out of Done removes Completed, and a Started that is there is kept');
  const rest = await call('POST', 'columns/own', { name: 'Ready' });
  eq([rest.status, file('own').includes('\n## Ready\n')], [200, true], 'columns: CONTROL a column can be added');
  eq([(await call('DELETE', 'columns/own/testing')).status, (await call('DELETE', 'columns/own/next')).status, (await call('DELETE', 'columns/own/ready')).status], [409, 409, 200], 'columns: only one without cards and text can be deleted');

  // Two headings with the same id
  const broken = await call('GET', 'board/broken');
  eq([broken.status, /1.*3/.test(broken.data.error), file('broken')], [500, true, '## C++\n\n## C#\n'], 'columns: the file cannot be read, and nothing is written');

  // Ids
  writeFileSync(join(dir, 'own', 'PLAN.md'), '## Backlog\n\n### By hand\nx\n');
  const hand = (await call('GET', 'board/own')).data.columns[0].cards[0].id;
  eq((await call('PATCH', `cards/own/${encodeURIComponent(hand)}`, { title: 'Other' })).status, 400, 'ids: a card without an id cannot be renamed');
  const report = await call('GET', 'repair/own');
  eq([report.data.changes.map((c: any) => c.kind), file('own')], [['missing'], '## Backlog\n\n### By hand\nx\n'], 'ids: repair only reports');
  await call('POST', 'repair/own', { write: true, mtime: report.data.mtime });
  eq(/### By hand\nx\n- \*\*Id:\*\* [0-9a-f-]{36}\n$/.test(file('own')), true, 'ids: repair --write gives the card an id');
} finally {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nformat-spec-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
