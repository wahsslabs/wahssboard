// Changing an existing card: an edit of one field touches only that field's lines, byte for
// byte; text that the model cannot reproduce is marked (`markdown`) and never overwritten; no
// way of writing loses text silently. A card with paragraphs, checkboxes, a code block or a
// comment must not lose everything but its first line.
//
// THE EXPECTED FILES ARE WRITTEN BY HAND, line by line from the input, never from `bodyRows`
// or another function that is being tested. The sweep over every body and change has one
// simple rule of its own: every line of the old file except the named one is still there, in
// the same order.
//
// Two levels: the core (`patchCardCore`), and the same changes over HTTP on a real server:
// PATCH as the board sends it, the batch (`apply`), the operation that the MCP tool builds,
// and archiving.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlan, serializePlan } from './parser.ts';
import { readTeam } from './team.ts';
import { patchCardCore } from './patch-core.ts';
import { repairPlanText } from './repair-ids.ts';
import { buildEditOp } from '../bin/lib/mcp-tools.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(__dirname, 'index.ts');

let failed = 0, passed = 0;
function eq(got, expected, label) {
  if (JSON.stringify(got) === JSON.stringify(expected)) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}
function truthy(v, label) {
  if (v) { passed++; } else { failed++; console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`); }
}

// ── The bodies ──
// `rows` are the card's lines between the heading and the Id line. Each body says what reading
// should give (`header`, `description`, `markdown`) and where an addition goes: `before` and
// `after` are the line number in the CARD (the heading is 0) of the new line, `null` when it
// is written on the body's only line, and `'refused'` when it is rejected.
type Body = {
  rows: string[];
  header: boolean;
  // Only for a body of one line, which the model reproduces. For a Markdown card `description`
  // is a sanitised preview, and its wording is not tested here.
  description?: string;
  // The Id line right below the heading instead of last.
  idFirst?: boolean;
  // Which of `rows` is the body's only text line, when it is not the first.
  textAt?: number;
  // The text is all the card has besides Id: without it, it would become a heading.
  onlyText?: boolean;
  // Lines last in `rows` that belong to the COLUMN's tail when the card is last in its column:
  // pure comments, `---` and blank lines after the card's last content.
  tail?: number;
  markdown: string | null;
  before?: number | null;
  after?: number | null | 'refused';
};
const RICH = [
  'First *para* `Map<K,V>`.', '',
  '- [ ] one', '- [x] two', '  - nested', '',
  '```js', 'const x = a < b;', '', 'if (x) y();', '```', '',
  '| a | b |', '|---|---|', '| 1 | 2 |', '',
  '<!-- note -->', '', '---', '',
  'Last.',
];
const BODIES: Record<string, Body> = {
  // A stranger's card: paragraphs, nested checkboxes, a code block, a table, a comment and
  // `---`. The comment and the rule are between text lines and so belong to the raw text.
  rich: {
    rows: RICH, header: false, markdown: RICH.join('\n'),
    before: 1, after: RICH.length + 2,
  },
  // Text after the checkboxes: the list belongs with the text, so the body is Markdown.
  checkboxes: {
    rows: ['- [ ] a', '- [ ] b', 'After'], header: false, markdown: '- [ ] a\n- [ ] b\nAfter',
    before: 1, after: 5,
  },
  // One line with checkboxes below is still a card of one line. Checkboxes without text:
  // checklist-test.ts.
  lineThenCheckboxes: {
    rows: ['One line', '- [ ] a', '- [x] b'], header: false, markdown: null,
    description: 'One line', before: null, after: null,
  },
  // A pure comment is not text: `###` stays a heading.
  commentOnly: { rows: ['<!-- todo -->'], header: true, markdown: null, description: '', tail: 1 },
  // Text on the same line as a comment is text, but the model cannot write the line back, so
  // it is Markdown.
  textWithComment: {
    rows: ['Fix it <!-- soon --> now'], header: false, markdown: 'Fix it <!-- soon --> now',
    before: 1, after: 3,
  },
  // One line with a comment below: the body is ONE line and can be edited.
  lineThenComment: {
    rows: ['One line', '<!-- note -->', '', '---'], header: false, markdown: null,
    description: 'One line', before: null, after: null, tail: 3, onlyText: true,
  },
  line: { rows: ['One line'], header: false, markdown: null, description: 'One line', before: null, after: null, onlyText: true },
  // A line that the sanitiser would have changed: marked instead of rewritten.
  mapKV: {
    rows: ['Use Map<K,V> here'], header: false, markdown: 'Use Map<K,V> here',
    before: 1, after: 3,
  },
  // Fields BEFORE the text: the addition goes by the text, not right below the title.
  fieldFirst: {
    rows: ['- **Type:** bug', '', 'Text after', '', 'More'], header: false, markdown: 'Text after\n\nMore',
    before: 3, after: 7,
  },
  // Only keys of one's own: shown as the card's text.
  freeKeys: {
    rows: ['- **Files:** a.ts', '- **Why:** b'], header: false, markdown: '- **Files:** a.ts\n- **Why:** b',
    before: 1, after: 4,
  },
  // A comment line right after the text line, last in the card. Last in the column it belongs
  // to the column's tail.
  lineThenBareComment: {
    rows: ['One line', '<!-- x -->'], header: false, markdown: null,
    description: 'One line', before: null, after: null, tail: 1, onlyText: true,
  },
  // A key of one's own BEFORE the text line: the body's line is still the text line. A new
  // body replaces it, not the key line above.
  freeKeyThenLine: {
    rows: ['- **Files:** a.ts', 'One line'], header: false, markdown: null,
    description: 'One line', before: null, after: null, textAt: 1,
  },
  // A key of one's own next to one text line does not lock the card.
  lineAndFreeKey: {
    rows: ['One line', '- **Files:** a.ts'], header: false, markdown: null,
    description: 'One line', before: null, after: null,
  },
  // A comment that is never closed: everything after it is invisible, an addition too. The Id
  // line stands before the comment for that reason. An addition after the body goes BEFORE the
  // comment, where it can be seen.
  unclosed: {
    rows: ['Text', 'Second', '<!-- never closed', 'more'], header: false, markdown: 'Text\nSecond',
    idFirst: true, before: 2, after: 5,
  },
  // If the comment opens on the body's last line there is no visible place after it: before
  // works, after is rejected.
  unclosedOnText: {
    rows: ['Text', 'Tail <!-- never closed', 'more'], header: false, markdown: 'Text\nTail <!-- never closed',
    idFirst: true, before: 2, after: 'refused',
  },
  // A single text line that begins inside a comment carries the comment's end. It may never be
  // replaced like an ordinary line.
  closesOnText: {
    rows: ['<!-- a', 'b --> Text'], header: false, markdown: 'b --> Text',
    before: 1, after: 4,
  },
  // The comment opens on the body's last line and closes further down: an addition after the
  // body goes after the comment's end.
  opensOnText: {
    rows: ['Text', 'Tail <!-- a', 'b -->'], header: false, markdown: 'Text\nTail <!-- a',
    before: 1, after: 5,
  },
  // A field line BETWEEN the text lines is not part of the text.
  fieldBetween: {
    rows: ['Text', '- **Type:** bug', 'More'], header: false, markdown: 'Text\nMore',
    before: 1, after: 5,
  },
  // The body begins inside a comment: an addition before it goes outside the comment.
  startsInComment: {
    rows: ['<!-- a', 'b --> Text', 'More'], header: false, markdown: 'b --> Text\nMore',
    before: 1, after: 5,
  },
  empty: { rows: [], header: true, markdown: null, description: '' },
  // A single line that starts with a bullet, common from agents, is an ordinary line.
  singleBullet: {
    rows: ['- a<br>- b'], header: false, markdown: null, description: '- a<br>- b', before: null, after: null, onlyText: true,
  },
};

const NEIGHBOUR = ['### Neighbour', 't', '- **Id:** g', ''];
const cardLines = (b: Body, title = 'Old') => (b.idFirst
  ? [`### ${title}`, '- **Id:** x1', ...b.rows, '']
  : [`### ${title}`, ...b.rows, '- **Id:** x1', '']);
const fileOf = (card: string[]) => ['# P', '', '## Backlog', '', ...card, ...NEIGHBOUR, '## Doing', '', '## Done', ''].join('\n');
const deps: any = { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x' };
const stamp = { author: 'code', at: '2030-01-02 09:00' };
const patch = (text: string, body: Record<string, any>, id = 'x1'): any => {
  const parsed = parsePlan(text);
  const foundCard = parsed.columns.flatMap(c => c.cards).find(c => c.id === id)!;
  // A throw becomes a value, so that it fails one assertion instead of stopping the test file.
  // A whole text is sent with the key of the text that was read (checklist-test.ts tests the
  // key).
  const sent = typeof body.markdown === 'string' ? { markdownKey: foundCard.markdownKey, ...body } : body;
  try { return patchCardCore({ team: readTeam(), parsed, cardId: id, foundCard, body: sent, projectName: 'P', deps, stamp }); } catch (e) { return { ok: false, status: `THROWN: ${e.message}`, error: '' }; }
};
const outOf = (r: any): string => (r.ok ? r.out : `REFUSED ${r.status}`);
const withRow = (card: string[], at: number, ...rows: string[]) => [...card.slice(0, at), ...rows, ...card.slice(at)];
// Is every line of `old` still in `now`, in the same order? Gives the ones that are missing.
const missing = (old: string[], now: string[]) => {
  const gone: string[] = [];
  let i = 0;
  for (const row of old) {
    const j = now.indexOf(row, i);
    if (j < 0) gone.push(row); else i = j + 1;
  }
  return gone;
};

// ── Reading: card or heading, description and markdown ──
for (const [name, b] of Object.entries(BODIES)) {
  const card = parsePlan(fileOf(cardLines(b))).columns[0].cards[0];
  eq(card.isHeader, b.header, `reading ${name}: card or heading`);
  eq(card.markdown, b.markdown, `reading ${name}: markdown`);
  if (b.markdown === null) eq(card.description, b.description, `reading ${name}: description`);
  // The preview exists, is sanitised and has no comment in it.
  else truthy(card.description !== '' && !/<!--|<K,V>/.test(card.description), `reading ${name}: description is a sanitised preview`);
  eq(card.id, 'x1', `reading ${name}: the card's id`);
}

// ── The title: exactly the heading line ──
for (const [name, b] of Object.entries(BODIES)) {
  const r = patch(fileOf(cardLines(b)), { title: 'New' });
  eq(outOf(r), fileOf(cardLines(b, 'New')), `title ${name}: only the heading line changes`);
  // The same title: the file is as it was.
  eq(outOf(patch(fileOf(cardLines(b)), { title: 'Old' })), fileOf(cardLines(b)), `title ${name}: the same title changes nothing`);
}
{
  // The spaces on the heading line and `####` stay.
  const text = ['## Backlog', '####  Old  ', 'a', '', 'b', '- **Id:** x1', ''].join('\n');
  eq(outOf(patch(text, { title: 'New' })), ['## Backlog', '####  New', 'a', '', 'b', '- **Id:** x1', ''].join('\n'), 'title: the heading line\'s prefix is kept');
  eq(outOf(patch(text, { title: 'Old' })), text, 'title: the same title does not touch a heading line that ends in spaces');
}

// ── A title with a type: the heading line and the field's line ──
for (const [name, b] of Object.entries(BODIES)) {
  if (b.header) continue;
  const r = patch(fileOf(cardLines(b)), { title: 'New', type: 'task' });
  const old = cardLines(b);
  const now = outOf(r).split('\n');
  const typeRow = old.indexOf('- **Type:** bug');
  // If the field exists its line is replaced. Otherwise one new line, and no other moves.
  const expected = typeRow >= 0
    ? old.map((row, i) => (i === 0 ? '### New' : i === typeRow ? '- **Type:** task' : row))
    : null;
  if (expected) eq(outOf(r), fileOf(expected), `title+type ${name}: the heading line and the field's line`);
  else {
    eq(missing(old.slice(1), now), [], `title+type ${name}: every other line is still there, in order`);
    eq(now.length, fileOf(old).split('\n').length + 1, `title+type ${name}: exactly one line was added`);
    truthy(now.includes('- **Type:** task') && now.includes('### New'), `title+type ${name}: both changes were written`);
  }
}

// ── Additions: before, after, both ──
for (const [name, b] of Object.entries(BODIES)) {
  if (b.header) continue;
  const old = cardLines(b);
  const text = fileOf(old);
  const row1 = b.rows[b.textAt ?? 0];

  // BEFORE
  const before = patch(text, { prependBody: 'NEW' });
  if (b.before === null) eq(outOf(before), fileOf(old.map(r => (r === row1 ? `NEW<br><br>${row1}` : r))), `before ${name}: written on the body's line`);
  else eq(outOf(before), fileOf(withRow(old, b.before!, 'NEW', '')), `before ${name}: a paragraph of its own before the body`);

  // AFTER
  const after = patch(text, { appendBody: 'NEW' });
  if (b.after === 'refused') {
    eq(after.ok, false, `after ${name}: rejected`);
    truthy(!after.ok && after.status === 400 && /comment/.test(after.error) && /prepend/.test(after.error), `after ${name}: 400 that says why and what to do`);
  } else if (b.after === null) eq(outOf(after), fileOf(old.map(r => (r === row1 ? `${row1}<br><br>NEW` : r))), `after ${name}: written on the body's line`);
  else eq(outOf(after), fileOf(withRow(old, b.after! - 1, '', 'NEW')), `after ${name}: a paragraph of its own after the body`);

  // BOTH
  if (b.after === 'refused') continue;
  const both = patch(text, { prependBody: 'TOP', appendBody: 'END' });
  if (b.before === null) eq(outOf(both), fileOf(old.map(r => (r === row1 ? `TOP<br><br>${row1}<br><br>END` : r))), `both ${name}: on the body's line`);
  else eq(outOf(both), fileOf(withRow(withRow(old, (b.after as number) - 1, '', 'END'), b.before!, 'TOP', '')), `both ${name}: one paragraph before and one after`);
  truthy(both.ok && both.changedFields.includes('body'), `both ${name}: the change is reported as body`);
}

// ── The whole body: replaced on a card of one line, rejected on a Markdown card ──
for (const [name, b] of Object.entries(BODIES)) {
  if (b.header) continue;
  const old = cardLines(b);
  const text = fileOf(old);
  for (const [what, body] of [['a new body', { description: 'NEW' }], ['clearing', { description: '' }], ['cleared with null', { description: null }]] as const) {
    const r = patch(text, body);
    if (b.markdown !== null) {
      eq(r.ok, false, `${what} ${name}: rejected on a Markdown card`);
      truthy(!r.ok && r.status === 400 && r.code === 'markdown-kept', `${what} ${name}: 400 with the code`);
    } else if (b.onlyText && !body.description) {
      eq([r.ok, r.status, r.code], [false, 400, 'card-to-heading'], `${what} ${name}: refused, since the card would become a heading`);
    } else {
      const row1 = b.rows[b.textAt ?? 0];
      const expected = body.description ? old.map(row => (row === row1 ? 'NEW' : row)) : old.filter(row => row !== row1);
      eq(outOf(r), fileOf(expected), `${what} ${name}: only the body's line`);
    }
  }
}
{
  // No body: the text goes right below the title, and the fields stay.
  const old = ['### Old', '- **Type:** bug', '- **Id:** x1', ''];
  eq(outOf(patch(fileOf(old), { description: 'NEW' })), fileOf(['### Old', 'NEW', '- **Type:** bug', '- **Id:** x1', '']), 'a new body on a card without text: the line below the title');
  eq(outOf(patch(fileOf(old), { appendBody: 'NEW' })), fileOf(['### Old', 'NEW', '- **Type:** bug', '- **Id:** x1', '']), 'an addition on a card without text: the line below the title');
}

// A `####` belongs under a heading: one that is moved keeps its level below a heading, and
// becomes `###` when there is none above it.
{
  const card = ['#### Moved', 'Text.', '- **Id:** x1'];
  const under = ['### Section', '- **Id:** h1'];
  const source = parsePlan(['## Backlog', ...card, '', '## Waiting', ...under, ''].join('\n'));
  const order = (...ids: string[]) => serializePlan(source, [
    { id: 'backlog', cards: [] }, { id: 'waiting', cards: ids.map(id => ({ id })) },
  ]).split('\n').filter(l => l.startsWith('#'));
  eq(order('h1', 'x1'), ['## Backlog', '## Waiting', '### Section', '#### Moved'], 'a moved #### under a heading keeps its level');
  eq(order('x1', 'h1'), ['## Backlog', '## Waiting', '### Moved', '### Section'], 'a moved #### above the heading becomes ###');
}

// ── A field never turns a heading into a card ──
// Clearing a field that the heading does not have changes nothing, so it is accepted.
{
  const text = fileOf(['### Old', '- **Id:** x1', '']);
  for (const [field, value] of [['type', 'bug'], ['value', 'high'], ['size', 'S'], ['assigned', 'code'], ['planned', '2030-01-01']]) {
    const r = patch(text, { [field]: value });
    eq([r.ok, r.ok ? 200 : r.status], [false, 400], `a heading cannot get ${field}`);
    eq(outOf(patch(text, { [field]: '' })), text, `clearing ${field} on a heading changes nothing`);
  }
}

// ── A change never turns a card into a heading ──
// The card loses its last text or its last field. The rule looks at the result, so every way
// there is listed: the fields, the text, the checklist item, the comment and the move.
{
  const only = (...rows: string[]) => fileOf(['### Old', ...rows, '- **Id:** x1', '']);
  const NOTE = '> - **2030-01-01 09:00 code:** hi';
  const key = (text: string, what: 'comments' | 'checklist') => parsePlan(text).columns[0].cards[0][what]![0].key;
  const inDone = (...rows: string[]) => ['# P', '', '## Backlog', '', '### Group', '- **Id:** g', '', '## Done', '', '### Old', ...rows, '- **Id:** x1', ''].join('\n');
  const REFUSED: [string, string, Record<string, any>][] = [
    ...([['Type', 'bug', 'type'], ['Value', 'high', 'value'], ['Size', 'S', 'size'], ['Assigned', 'code', 'assigned'], ['Planned', '2030-01-01', 'planned']] as const)
      .flatMap(([line, value, field]) => ['', null].map(empty => [`${line} ${JSON.stringify(empty)}`, only(`- **${line}:** ${value}`), { [field]: empty }] as [string, string, Record<string, any>])),
    ['two fields in one call', only('- **Type:** bug', '- **Size:** S'), { type: '', size: '' }],
    ['text and field in one call', only('T', '- **Type:** bug'), { description: '', type: '' }],
    ['title and field in one call', only('- **Type:** bug'), { title: 'New', type: '' }],
    ['the text with only a tag', only('T'), { description: '<br>' }],
    ['the text as Markdown', only('T', '', 'U'), { markdown: '' }],
    ['the text becomes an HTML comment', only('T', '', 'U'), { markdown: '<!-- x -->' }],
    ['the last checklist item', only('- [ ] a'), { deleteItem: key(only('- [ ] a'), 'checklist') }],
    ['the last comment', only(NOTE), { deleteComment: key(only(NOTE), 'comments') }],
    // The move out of Done removes Completed.
    ['a move out of Done', inDone('- **Completed:** 2030-01-01'), { column: 'backlog' }],
  ];
  for (const [what, text, body] of REFUSED) {
    const before = parsePlan(text).columns.flatMap(c => c.cards).find(c => c.id === 'x1')!;
    const r = patch(text, body);
    eq([before.isHeader, r.ok, r.status, r.code], [false, false, 400, 'card-to-heading'], `card to heading, ${what}: refused`);
  }
  // If the card still has text or a field, the same change goes through.
  const ALLOWED: [string, string, Record<string, any>][] = [
    ['the field, with text left', only('T', '- **Type:** bug'), { type: '' }],
    ['the field, with another field left', only('- **Type:** bug', '- **Size:** S'), { type: '' }],
    ['the text, with a field left', only('T', '- **Type:** bug'), { description: '' }],
    ['the text, with a checklist item left', only('T', '- [ ] a'), { description: '' }],
    ['the text, with a comment left', only('T', NOTE), { description: '' }],
    ['the text of a ####', only('T').replace('### Old', '#### Old'), { description: '' }],
    ['a move out of Done, with text left', inDone('T', '- **Completed:** 2030-01-01'), { column: 'backlog' }],
    ['a move of a #### to Doing', only().replace('### Old', '#### Old'), { column: 'doing' }],
  ];
  for (const [what, text, body] of ALLOWED) {
    const r = patch(text, body);
    eq([r.ok, r.ok && parsePlan(r.out).columns.flatMap(c => c.cards).find(c => c.id === 'x1')!.isHeader], [true, false], `card to heading, ${what}: goes through, and the card is a card`);
  }
  // The exception: a `####` with only a title may become a heading by a move.
  {
    const r = patch(only().replace('### Old', '#### Old').replace('## Doing\n', '## Doing\n\n## Waiting\n'), { column: 'waiting' });
    eq([r.ok, r.ok && parsePlan(r.out).columns.find(c => c.id === 'waiting')!.cards.map(c => [c.id, c.isHeader])], [true, [['x1', true]]], 'card to heading, the exception: a #### with only a title is moved, and becomes a heading');
  }
  // A real heading can be changed as before.
  const heading = ['# P', '', '## Backlog', '', '### Head', '- **Id:** x1', '', '### Under', 't', '- **Id:** u', '', '## Doing', '', '## Waiting', ''].join('\n');
  for (const [what, body, column, under] of [
    ['a new title', { title: 'New' }, 'backlog', 'backlog'], ['cleared text', { description: '' }, 'backlog', 'backlog'], ['a cleared field', { type: '' }, 'backlog', 'backlog'],
    ['a new place', { position: 1 }, 'backlog', 'backlog'], ['a move alone', { column: 'waiting' }, 'waiting', 'backlog'], ['a move with its cards', { column: 'doing', withCards: true }, 'doing', 'doing'],
  ] as const) {
    const r = patch(heading, body);
    const variantName = (id: string) => parsePlan(r.out).columns.find(c => c.cards.some(k => k.id === id))!.id;
    eq(r.ok && [parsePlan(r.out).columns.flatMap(c => c.cards).find(c => c.id === 'x1')!.isHeader, variantName('x1'), variantName('u')], [true, column, under], `heading, ${what}: goes through, and the heading is a heading`);
  }
}

// ── The sweep: every other line stays, in order ──
// Catches a body or a change that the expected files above do not list. Compares lines
// directly.
const CHANGES: Record<string, { body: Record<string, any>; owns: (row: string, i: number, b: Body) => boolean; }> = {
  title: { body: { title: 'New' }, owns: (_r, i) => i === 0 },
  before: { body: { prependBody: 'NEW' }, owns: (r, _i, b) => b.before === null && r === b.rows[b.textAt ?? 0] },
  after: { body: { appendBody: 'NEW' }, owns: (r, _i, b) => b.after === null && r === b.rows[b.textAt ?? 0] },
  both: { body: { prependBody: 'TOP', appendBody: 'END' }, owns: (r, _i, b) => b.before === null && r === b.rows[b.textAt ?? 0] },
  titleAndType: { body: { title: 'New', type: 'task' }, owns: (r, i) => i === 0 || r === '- **Type:** bug' },
  body: { body: { description: 'NEW' }, owns: (r, _i, b) => r === b.rows[b.textAt ?? 0] },
  emptied: { body: { description: '' }, owns: (r, _i, b) => r === b.rows[b.textAt ?? 0] },
};
for (const [name, b] of Object.entries(BODIES)) {
  if (b.header) continue;
  const old = cardLines(b);
  for (const [what, change] of Object.entries(CHANGES)) {
    const r = patch(fileOf(old), change.body);
    if (!r.ok) {
      // A rejected call writes nothing: the core gives no text back.
      eq(r.status, 400, `sweep ${name}/${what}: rejected with 400, never silently`);
      continue;
    }
    const kept = old.filter((row, i) => !change.owns(row, i, b));
    const card = r.out.split('\n').slice(4, r.out.split('\n').indexOf('### Neighbour'));
    eq(missing(kept, card), [], `sweep ${name}/${what}: every other line in the card is still there, in order`);
    truthy(r.out.endsWith([...NEIGHBOUR, '## Doing', '', '## Done', ''].join('\n')), `sweep ${name}/${what}: the rest of the file untouched`);
    // And nothing disappears when read: the card is there with its id.
    truthy(parsePlan(r.out).columns[0].cards[0].id === 'x1', `sweep ${name}/${what}: the card is read with the same id`);
  }
}

// ── Last in the column: the card's text belongs to the card, not to the column's tail ──
// After a column's LAST card the parser separates a tail (pure comments, `---` and blank
// lines) that belongs to the column and stays when the card is moved. A text line that only
// shares its line with a comment, `Fix it <!-- soon --> now`, is not tail: it would be left
// behind when the card is moved or archived, and end up below the card before. Here every body
// is last in its column, with the Id line BEFORE it so that nothing protects its last lines.
{
  const lastCard = (b: Body, id = true) => ['### Old', ...(id ? ['- **Id:** x1'] : []), ...b.rows, ''];
  const lastFile = (card: string[]) => ['# P', '', '## Backlog', '', ...NEIGHBOUR, ...card, '## Doing', '', '## Done', ''].join('\n');
  const section = (text: string, heading: string) => { const l = text.split('\n'); const a = l.indexOf(heading); const b = l.findIndex((r, i) => i > a && r.startsWith('## ')); return l.slice(a + 1, b < 0 ? undefined : b); };
  for (const [name, b] of Object.entries(BODIES)) {
    const own = b.rows.slice(0, b.rows.length - (b.tail ?? 0)).filter(r => r !== '');
    const tail = b.rows.slice(b.rows.length - (b.tail ?? 0)).filter(r => r !== '');
    const text = lastFile(lastCard(b));
    const card = parsePlan(text).columns[0].cards[1];
    eq([card.id, card.isHeader, card.markdown], ['x1', b.header, b.markdown], `last ${name}: read as the same card as in the middle of the column`);
    if (b.markdown === null && !b.header) eq(card.description, b.description, `last ${name}: description`);
    eq(missing(own, card.raw.split('\n')), [], `last ${name}: the card's own lines are in the card's raw text`);

    // The move: the card's lines come along, the tail stays.
    if (!b.header) {
      const r = patch(text, { column: 'doing' });
      const out = outOf(r);
      eq(missing(['### Old', '- **Id:** x1', ...own], section(out, '## Doing')), [], `last ${name} move: heading, Id and every line of its own are in Doing, in order`);
      eq(missing([...NEIGHBOUR.filter(x => x !== ''), ...tail], section(out, '## Backlog').filter(x => x !== '')), [], `last ${name} move: the neighbour and the column's tail stay in Backlog`);
      eq(section(out, '## Backlog').filter(x => x !== '').length, NEIGHBOUR.length - 1 + tail.length, `last ${name} move: nothing of the card was left in Backlog`);
    }

    // The repair (`wahss repair --write`): a card without an Id gets one, and the text is
    // untouched.
    const withoutId = lastFile(lastCard(b, false));
    // (The neighbour's short id is repaired too, so read the card's new id from the list of
    // changes.)
    let n = 0;
    const repaired = repairPlanText(withoutId, { mint: () => `0000000${n++}-0000-4000-8000-000000000000` });
    const newId = repaired.changes.find(c => c.title === 'Old')?.newId;
    const after = repaired.ok ? parsePlan(repaired.out).columns[0].cards[1] : null;
    eq(repaired.ok && [after!.id === newId, after!.isHeader, after!.markdown], [true, b.header, b.markdown], `last ${name} repair: the card gets its id and is read with the same text`);
    eq(repaired.ok && missing(withoutId.split('\n').filter(x => x !== '' && !x.startsWith('- **Id:**')), repaired.out.split('\n')), [], `last ${name} repair: every line of the file is still there, in order`);
  }
}

// ── An addition is new text and is checked as such ──
{
  const text = fileOf(cardLines(BODIES.rich));
  // Text that starts like structure must never become structure. On a Markdown card it is
  // written as a line of its own, where `## Doing` would be a column.
  const structure = patch(text, { prependBody: '## Doing' });
  eq(outOf(structure), fileOf(withRow(cardLines(BODIES.rich), 1, '&#35;# Doing', '')), 'an addition that starts like structure: the first character is encoded');
  eq(structure.ok && parsePlan(structure.out).columns.map(c => c.id), ['backlog', 'doing', 'done'], 'an addition that starts like structure: no new column');
  const field = patch(text, { appendBody: '- **Type:** bug' });
  eq(field.ok && parsePlan(field.out).columns[0].cards[0].type, null, 'an addition that looks like a field line: does not become a field');
  // A line break in the addition becomes <br> on the SAME line, never a new line in the file.
  const multiLine = patch(text, { appendBody: 'a\n### b' });
  eq(outOf(multiLine), fileOf(withRow(cardLines(BODIES.rich), RICH.length + 1, '', 'a<br>### b')), 'an addition with a line break: one line in the file');
  // Disallowed HTML is rejected, as in a whole body.
  const html = patch(text, { prependBody: 'x <script>alert(1)</script>' });
  truthy(!html.ok && html.status === 400 && /script/.test(html.error), 'an addition with disallowed HTML: 400');
  // Only tags and no text: nothing to add, and it says so.
  for (const empty of ['<br>', '<div></div>']) {
    for (const b of [BODIES.rich, BODIES.line]) {
      const r = patch(fileOf(cardLines(b)), { appendBody: empty });
      truthy(!r.ok && r.status === 400 && /nothing/.test(r.error), `an addition that is empty after sanitising (${empty}): 400`);
    }
  }
  // The body already there is NOT checked: an addition works on a card whose text the
  // sanitiser would have changed, and that text stays untouched.
  const existing = patch(fileOf(cardLines(BODIES.mapKV)), { appendBody: 'ok' });
  eq(outOf(existing), fileOf(withRow(cardLines(BODIES.mapKV), 2, '', 'ok')), 'an addition on a card with unsanitised text: the text stays');
}

// ── A heading: text would make it a card, so an addition is rejected ──
for (const name of ['commentOnly', 'empty']) {
  const text = fileOf(cardLines(BODIES[name]));
  for (const body of [{ appendBody: 'x' }, { prependBody: 'x' }, { description: 'x' }]) {
    const r = patch(text, body);
    truthy(!r.ok && r.status === 400 && /section heading/.test(r.error), `heading ${name}: ${Object.keys(body)[0]} is rejected`);
  }
  // CONTROL: the title works, and the comment stays.
  eq(outOf(patch(text, { title: 'New' })), fileOf(cardLines(BODIES[name], 'New')), `heading ${name}: a change of title only touches the heading line`);
}

// ── A text edit does not tidy up the rest of the card ──
{
  // The order of fields, blank lines and the legacy name stay on a text edit.
  const old = ['### Old', 'Body', '', '- **Added:** 2026-01-01', '- **Prioritet:** hög', '- **Type:** bug', '- **Note:** a', '- **Note:** b', '- **Id:** x1', ''];
  eq(outOf(patch(fileOf(old), { title: 'New', description: 'NEW' })),
    fileOf(['### New', 'NEW', '', '- **Added:** 2026-01-01', '- **Prioritet:** hög', '- **Type:** bug', '- **Note:** a', '- **Note:** b', '- **Id:** x1', '']),
    'text edit: field order, blank line, Prioritet and a duplicate key of one\'s own stay');
  // CONTROL: the legacy name is still replaced when the VALUE changes.
  eq(outOf(patch(fileOf(old), { priority: 'low' })),
    fileOf(['### Old', 'Body', '', '- **Value:** low', '- **Added:** 2026-01-01', '- **Type:** bug', '- **Note:** a', '- **Note:** b', '- **Id:** x1', '']),
    'CONTROL: a new value writes Value and removes Prioritet');
  // A duplicate FIELD still stops a change of that field, but not of the text.
  const duplicate = ['### Old', 'Body', '- **Type:** bug', '- **Type:** story', '- **Id:** x1', ''];
  eq(outOf(patch(fileOf(duplicate), { title: 'New' })), fileOf(['### New', ...duplicate.slice(1)]), 'duplicate field: the title can be changed');
  truthy(!patch(fileOf(duplicate), { type: 'task' }).ok, 'CONTROL: a duplicate field stops a change of the field');
}

// ── Over HTTP: the same rule through every way of writing ──
function freePort() {
  return new Promise<number>(r => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = (probe.address() as AddressInfo);
      probe.close(() => r(port));
    });
  });
}

const dir = mkdtempSync(resolve(tmpdir(), 'wahss-cardraw-'));
const projDir = resolve(dir, 'R');
const planPath = resolve(projDir, 'PLAN.md');
const archivePath = resolve(projDir, 'PLAN-ARCHIVE.md');
let server: ReturnType<typeof spawn> | null = null;
try {
  mkdirSync(projDir, { recursive: true });
  const richCard = (id: string, title: string) => [`### ${title}`, ...RICH, '- **Type:** task', `- **Id:** ${id}`, ''];
  // The card to archive: comments BEFORE and AFTER the text, so that cutting from the first
  // `<!--` to the last `-->` would take the text. And a card that ends with `---`.
  const ARCHIVED = ['### To archive', '<!-- a -->', 'real text', '- **Id:** ark', '<!-- b -->', ''];
  const RULED = ['### Ruled', 'ruled text', '- **Id:** rul', '', '---', ''];
  const START = [
    '# R', '', '## Backlog', '',
    ...richCard('p1', 'Patch'), ...richCard('a1', 'Apply'), ...richCard('m1', 'Mcp'),
    ...ARCHIVED, ...RULED,
    '### Last', 'one line', '- **Id:** last', '',
    '## Doing', '', '## Done', '',
  ];
  writeFileSync(planPath, START.join('\n'), 'utf8');
  const configPath = resolve(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'R', path: planPath }] }), 'utf8');

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  server = spawn('node', [SERVER], {
    env: { ...process.env, PORT: String(port), WAHSS_CONFIG: configPath, WAHSS_STATE_DIR: resolve(dir, 'logs'), HOME: dir, XPC_SERVICE_NAME: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  server.stdout!.on('data', d => { bootLog += d; });
  server.stderr!.on('data', d => { bootLog += d; });
  {
    const end = Date.now() + 120_000;
    let up = false;
    while (!up && Date.now() < end) {
      try { up = (await fetch(`${url}/api/projects`)).ok; } catch { /* not up yet */ }
      if (!up) await new Promise<void>(r => setTimeout(r, 100));
    }
    if (!up) { console.log(bootLog); throw new Error('the server did not start'); }
  }
  const call = async (method: string, path: string, body: unknown, headers: Record<string, string>) => {
    const res = await fetch(`${url}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    let data: any = null;
    try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, data };
  };
  const lines = () => readFileSync(planPath, 'utf8').split('\n');
  // The line numbers that differ between two versions of the file, when they are equally long.
  const changedRows = (a: string[], b: string[]) => a.map((row, i) => (row === b[i] ? -1 : i)).filter(i => i >= 0);

  // (1) PATCH as the board sends it: no client header, with mtime.
  {
    const before = lines();
    const board = await call('GET', '/api/board/R', null, {});
    const card = board.data.columns[0].cards.find((c: any) => c.id === 'p1');
    eq(card.markdown, RICH.join('\n'), 'HTTP board: the card has its raw text as markdown');
    const r = await call('PATCH', '/api/cards/R/p1', { title: 'Patched', mtime: board.data.mtime }, {});
    eq(r.status, 200, 'HTTP PATCH title: 200');
    const after = lines();
    eq(after.length, before.length, 'HTTP PATCH title: the same number of lines');
    eq(changedRows(before, after), [before.indexOf('### Patch')], 'HTTP PATCH title: exactly the heading line changed');
    eq(after[before.indexOf('### Patch')], '### Patched', 'HTTP PATCH title: the new title');
    // The whole body is rejected, also from the board, and the file is untouched.
    const body = await call('PATCH', '/api/cards/R/p1', { description: 'new' }, {});
    eq(body.status, 400, 'HTTP PATCH body on a Markdown card: 400');
    eq(lines(), after, 'HTTP PATCH body on a Markdown card: nothing was written');
  }

  // (2) The batch: a title and an addition in one operation.
  {
    const before = lines();
    const at = before.indexOf('### Apply');
    const r = await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'a1', title: 'Applied', appendBody: 'END' }] }, { 'X-Wahss-Client': 'cli' });
    eq(r.status, 200, 'HTTP apply: 200');
    const expected = [...before];
    expected[at] = '### Applied';
    expected.splice(at + RICH.length + 1, 0, '', 'END');
    eq(lines(), expected, 'HTTP apply: the heading line and a paragraph after the body');
  }

  // (3) MCP: the operation that the tool builds from `prependBody`.
  {
    const before = lines();
    const at = before.indexOf('### Mcp');
    const op = buildEditOp('m1', { project: 'R', id: 'm1', prependBody: 'NEWEST' });
    const r = await call('POST', '/api/apply/R', { ops: [op] }, { 'X-Wahss-Client': 'chat' });
    eq(r.status, 200, 'HTTP MCP prependBody: 200');
    const expected = [...before];
    expected.splice(at + 1, 0, 'NEWEST', '');
    eq(lines(), expected, 'HTTP MCP prependBody: a paragraph before the body, nothing else');
    // `body` (the whole body) is rejected on the same card.
    const whole = await call('POST', '/api/apply/R', { ops: [buildEditOp('m1', { project: 'R', id: 'm1', body: 'new' })] }, { 'X-Wahss-Client': 'chat' });
    eq(whole.status, 400, 'HTTP MCP body on a Markdown card: 400');
    eq(lines(), expected, 'HTTP MCP body on a Markdown card: nothing was written');
  }

  // (4) Archiving: the card's own comments and text come along.
  {
    const r = await call('POST', '/api/cards/R/ark/archive', {}, { 'X-Wahss-Client': 'cli' });
    eq(r.status, 200, 'HTTP archiving: 200');
    const archive = readFileSync(archivePath, 'utf8');
    truthy(archive.includes(['<!-- a -->', 'real text', '- **Id:** ark', '<!-- b -->'].join('\n')), 'HTTP archiving: comments, text and Id are in the archive, in order');
    truthy(/### To archive[^\n]*\n<!-- a -->/.test(archive), 'HTTP archiving: the body is below its heading');
    truthy(!readFileSync(planPath, 'utf8').includes('real text'), 'HTTP archiving: the card is gone from PLAN.md');
    // A `---` at the end does not come along: in the archive the next month would be inserted
    // after it.
    const r2 = await call('POST', '/api/cards/R/rul/archive', {}, { 'X-Wahss-Client': 'cli' });
    eq(r2.status, 200, 'HTTP archiving a card that ends with ---: 200');
    const archive2 = readFileSync(archivePath, 'utf8');
    truthy(archive2.includes('ruled text\n- **Id:** rul'), 'HTTP archiving a card that ends with ---: the text and Id are in the archive');
    eq(archive2.split('\n').filter(l => l === '---').length, 1, 'HTTP archiving: the card\'s final --- is dropped (only the archive\'s own rule is there)');
  }

  // (4b) Archiving the column's LAST card: the text comes along, also when it shares its line
  // with a comment. One project per body, so that every archive only has its own card.
  for (const [name, b] of Object.entries(BODIES)) {
    if (b.header) continue;
    const own = b.rows.slice(0, b.rows.length - (b.tail ?? 0)).filter(r => r !== '');
    const folder = resolve(dir, `A-${name}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(resolve(folder, 'PLAN.md'), ['# A', '', '## Backlog', '', '### Before', 'kept', '- **Id:** kept-1', '', '### Old', '- **Id:** x1', ...b.rows, '', '## Done', ''].join('\n'), 'utf8');
    const reg = await call('POST', '/api/projects', { dir: folder }, { 'X-Wahss-Client': 'cli' });
    const r = await call('POST', `/api/cards/${encodeURIComponent(reg.data?.project)}/x1/archive`, {}, { 'X-Wahss-Client': 'cli' });
    eq([reg.status, r.status], [201, 200], `HTTP archiving last ${name}: 200`);
    const archive = existsSync(resolve(folder, 'PLAN-ARCHIVE.md')) ? readFileSync(resolve(folder, 'PLAN-ARCHIVE.md'), 'utf8').split('\n') : [];
    const fromCard = archive.slice(archive.findIndex(l => l.startsWith('### Old')));
    eq(missing(['- **Id:** x1', ...own], fromCard), [], `HTTP archiving last ${name}: Id and every line of its own are in the archive below the card, in order`);
    const left = readFileSync(resolve(folder, 'PLAN.md'), 'utf8').split('\n');
    eq(own.filter(row => left.includes(row)), [], `HTTP archiving last ${name}: none of the card's lines were left in PLAN.md`);
  }

  // (4c) A new month in an archive without the rule at the top: the month goes BEFORE the
  // first month heading. Looking for the first `---` would find one inside an archived card's
  // text and split that card.
  {
    const folder = resolve(dir, 'M');
    mkdirSync(folder, { recursive: true });
    const OLD_TEXT = ['## 2020-11', '', '### Old one', 'row 1', '', '---', '', 'row 2', '- **Id:** old-1'];
    writeFileSync(resolve(folder, 'PLAN-ARCHIVE.md'), ['# Archive without a rule', '', ...OLD_TEXT, ''].join('\n'), 'utf8');
    writeFileSync(resolve(folder, 'PLAN.md'), ['# M', '', '## Backlog', '', '### Stays', 'text', '- **Id:** old-1-left', '', '### New one', 'new text', '- **Id:** new-1', '', '## Done', ''].join('\n'), 'utf8');
    const reg = await call('POST', '/api/projects', { dir: folder }, { 'X-Wahss-Client': 'cli' });
    const r = await call('POST', `/api/cards/${encodeURIComponent(reg.data?.project)}/new-1/archive`, {}, { 'X-Wahss-Client': 'cli' });
    eq(r.status, 200, 'HTTP new month: 200');
    const archive = readFileSync(resolve(folder, 'PLAN-ARCHIVE.md'), 'utf8');
    truthy(archive.includes(OLD_TEXT.join('\n')), 'HTTP new month: the old card is still in one piece, line by line');
    const lines = archive.split('\n');
    const newAt = lines.findIndex(l => /^## \d{4}-\d{2}$/.test(l) && l !== '## 2020-11');
    truthy(newAt > 0 && newAt < lines.indexOf('## 2020-11') && lines.indexOf('new text') > newAt && lines.indexOf('new text') < lines.indexOf('## 2020-11'),
      'HTTP new month: the new month and its card come before the old month\'s heading');
    eq(lines[0], '# Archive without a rule', 'HTTP new month: the archive\'s heading comes first');
  }

  // A PLAN.md that cannot be read: the board translates the error from the code and the
  // values, so both must reach the response.
  {
    const folder = resolve(dir, 'WRONG');
    mkdirSync(folder, { recursive: true });
    writeFileSync(resolve(folder, 'PLAN.md'), '# F\n\n## Backlog\n\n## Done\n', 'utf8');
    const reg = await call('POST', '/api/projects', { dir: folder }, { 'X-Wahss-Client': 'cli' });
    writeFileSync(resolve(folder, 'PLAN.md'), '# F\n\n## Backlog\n\n## Backlog\n', 'utf8');
    const answer = await fetch(`${url}/api/board/${encodeURIComponent(reg.data?.project)}`);
    const error = await answer.json();
    eq([answer.status, error.code, error.params?.first, error.params?.second], [500, 'plan-column-twice', 3, 5], 'HTTP unreadable PLAN.md: the code and the line numbers are in the response');
    truthy(error.error.includes('line 3') && error.error.includes('line 5'), 'HTTP unreadable PLAN.md: the text gives the lines');

    // A lock is for a card that exists. An old lock was not "just" taken.
    const lock = (cardId: string, locker: string, project = 'M') => call('POST', '/api/lock', { project, cardId, locker }, {});
    const unknown = await lock('no-such', 'ui-a');
    eq([unknown.status, unknown.data?.code], [404, 'card-unknown'], 'HTTP lock: a card that does not exist gives 404');
    eq([(await lock('x', 'ui-a', 'No such')).data?.code], ['project-unknown'], 'HTTP lock: a project that does not exist gives 404');
    const first = await lock('old-1-left', 'ui-a');
    eq(first.status, 200, 'HTTP lock: a card that exists');
    const other = await lock('old-1-left', 'ui-b');
    eq([other.status, other.data?.code, other.data?.conflict?.locker], [423, 'card-locked', 'ui-a'], 'HTTP lock: a locked card is locked, not "just" locked');
    // If the plan cannot be read right now (a commit or an editor is writing it), the card
    // cannot be checked and the lock is given anyway. The panel only asks once.
    const plan = resolve(dir, 'M', 'PLAN.md'), whole = readFileSync(plan, 'utf8');
    for (const [what, cutOff] of [['unreadable', () => writeFileSync(plan, '# M\n\n## Backlog\n\n## Backlog\n', 'utf8')], ['gone', () => rmSync(plan)]] as [string, () => void][]) {
      cutOff();
      const r = await lock('new-lock', `ui-${what}`);
      eq([r.status, typeof r.data?.lock?.lockId], [200, 'string'], `HTTP lock: the plan file is ${what} right now, and the lock is given anyway`);
      eq((await lock('new-lock', 'ui-b')).status, 423, `HTTP lock: the plan file is ${what}, and the lock holds against others`);
      await call('DELETE', `/api/lock/${r.data?.lock?.lockId}`, null, {});
      writeFileSync(plan, whole, 'utf8');
    }
    eq((await lock('new-lock', 'ui-a')).status, 404, 'HTTP lock: CONTROL the plan can be read again, and the card does not exist');
  }

  // (4d) The board reads the archive line by line (ArchiveView.tsx), and `.` does not match
  // CR: with Windows line endings the months would show, but no cards.
  {
    const folder = resolve(dir, 'CR');
    mkdirSync(folder, { recursive: true });
    const ARCHIVE = '# Archive\n\n---\n\n## 2020-11\n\n### Old one\ntext\n- **Id:** old-1\n';
    const onDisk = ARCHIVE.replace(/\n/g, '\r\n');
    writeFileSync(resolve(folder, 'PLAN-ARCHIVE.md'), onDisk, 'utf8');
    writeFileSync(resolve(folder, 'PLAN.md'), '# CR\n\n## Backlog\n\n## Done\n', 'utf8');
    const reg = await call('POST', '/api/projects', { dir: folder }, { 'X-Wahss-Client': 'cli' });
    const answer = await fetch(`${url}/api/archive/${encodeURIComponent(reg.data?.project)}`);
    eq([answer.status, await answer.text()], [200, ARCHIVE], 'HTTP the archive of a CRLF file: the response has LF');
    eq(readFileSync(resolve(folder, 'PLAN-ARCHIVE.md'), 'utf8'), onDisk, 'HTTP the archive of a CRLF file: reading does not touch the file');
  }

  // (5) `wahss init` on a folder that already has a PLAN.md: the server counts what the board
  // does not show as cards, so that the command can say so.
  {
    const stranger = resolve(dir, 'Stranger');
    mkdirSync(stranger, { recursive: true });
    writeFileSync(resolve(stranger, 'PLAN.md'), [
      '# Stranger', '',
      '## Todo', 'Loose text under the column.', '',
      '### Titled only', '',
      '### Another title', '<!-- a note -->', '',
      '### With text', 'Body', '',
      '## Someday', '<!-- only a comment -->', '',
      '## Notes', '- a loose list', '',
    ].join('\n'), 'utf8');
    const r = await call('POST', '/api/projects', { dir: stranger }, { 'X-Wahss-Client': 'cli' });
    eq([r.status, r.data?.created], [201, false], 'HTTP init: a folder with its own PLAN.md is registered, the file is not created');
    eq(r.data?.notes, { columnsWithText: 2, sectionHeadings: 2 }, 'HTTP init: the number of columns with text below the heading and the number of ### without text');
    // CONTROL: a new, empty folder gets a created file and no counts.
    const empty = resolve(dir, 'Empty');
    mkdirSync(empty, { recursive: true });
    const r2 = await call('POST', '/api/projects', { dir: empty }, { 'X-Wahss-Client': 'cli' });
    eq([r2.status, r2.data?.created, r2.data?.notes], [201, true, undefined], 'HTTP init: CONTROL a new folder gets a created file and no counts');
  }
} finally {
  if (server) server.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\ncard-raw-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
