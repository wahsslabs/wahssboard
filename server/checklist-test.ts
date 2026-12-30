// Checklists on cards: the lines `- [ ] Text` in the card's text.
//
// THE EXPECTED VALUES ARE WRITTEN BY HAND, as in card-raw-test.ts: what each body is read as,
// and the whole file after a change, worked out line by line from the input and never with the
// functions being tested. The keys were calculated with `shasum`, outside the code.

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { parsePlan, serializePlan } from './parser.ts';
import { RESERVED_KEYS } from './fields.ts';
import { readTeam } from './team.ts';
import type { Card } from './parser.ts';
import { patchCardCore } from './patch-core.ts';
import { createCardCore } from './create-card.ts';
import { bypassesLock } from './card-changes.ts';
import { fenceMask } from './checklist-line.ts';
import { addItemInRaw, deleteItemInRaw, setItemInRaw, setMarkdownInRaw } from './card-raw.ts';
import { searchCards } from '../bin/lib/search.ts';
import { EMPTY_FILTERS, cardMatchesFilters } from '../src/lib/boardFilter.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const fileOf = (rows: string[]) => ['# P', '', '## Backlog', '', '### Card', ...rows, '- **Id:** x1', '', '### Next', 'n', '- **Id:** n1', '', '## Doing', '', '## Done', ''].join('\n');
const cardOf = (text: string): Card => { const all = parsePlan(text).columns.flatMap(c => c.cards); return all.find(c => c.id === 'x1') ?? all[0]; };
const read = (...rows: string[]) => cardOf(fileOf(rows));
// `text` is the card's text, `md` whether it is Markdown, `items` the items as `[x]2 text`:
// the box, the depth and the text.
const shape = (c: Card) => ({
  text: c.markdown ?? c.description, md: c.markdown !== null,
  items: (c.checklist ?? []).map(i => `[${i.done ? 'x' : ' '}]${i.depth} ${i.text}`),
});

// ── Reading ──
const READ: Record<string, { rows: string[]; text: string; md: boolean; items: string[]; }> = {
  'text and two items': { rows: ['<strong>Goal</strong><br>Text', '- [ ] a', '- [x] b'], text: '<strong>Goal</strong><br>Text', md: false, items: ['[ ]0 a', '[x]0 b'] },
  'only items': { rows: ['- [ ] a', '- [ ] b'], text: '', md: false, items: ['[ ]0 a', '[ ]0 b'] },
  'a single item': { rows: ['- [ ] a'], text: '', md: false, items: ['[ ]0 a'] },
  'every marker, a capital X and a tab': { rows: ['* [ ] a', '+ [X] b', '1. [ ] c', '2) [x] d', '-\t[ ]\te  '], text: '', md: false, items: ['[ ]0 a', '[x]0 b', '[ ]0 c', '[x]0 d', '[ ]0 e'] },
  'nested items': { rows: ['T', '- [ ] a', '  - [x] b', '\t\t- [ ] c', '    - [ ] d', '- [ ] e'], text: 'T', md: false, items: ['[ ]0 a', '[x]1 b', '[ ]2 c', '[ ]2 d', '[ ]0 e'] },
  'a field, a blank line, a rule and a comment between': { rows: ['T', '', '- [ ] a', '- **Type:** bug', '<!-- note -->', '---', '- [ ] b', '> - **2030-01-01 09:00 code:** hi'], text: 'T', md: false, items: ['[ ]0 a', '[ ]0 b'] },
  'a key of one\'s own by a text line': { rows: ['T', '- [ ] a', '- **Files:** a.ts'], text: 'T', md: false, items: ['[ ]0 a'] },
  'an arrow in the item': { rows: ['T', '- [ ] a --> b'], text: 'T', md: false, items: ['[ ]0 a --> b'] },
  'text after the items': { rows: ['- [ ] a', 'T'], text: '- [ ] a\nT', md: true, items: ['[ ]0 a'] },
  'text before and after': { rows: ['T', '- [ ] a', 'U'], text: 'T\n- [ ] a\nU', md: true, items: ['[ ]0 a'] },
  'lines below an item': { rows: ['T', '- [ ] a', '  more'], text: 'T\n- [ ] a\n  more', md: true, items: ['[ ]0 a'] },
  'two text lines': { rows: ['T', 'U', '- [ ] a'], text: 'T\nU\n- [ ] a', md: true, items: ['[ ]0 a'] },
  'an ordinary bullet beside it': { rows: ['T', '- [ ] a', '- b'], text: 'T\n- [ ] a\n- b', md: true, items: ['[ ]0 a'] },
  'only keys of one\'s own and an item': { rows: ['- **Files:** a.ts', '- [ ] a'], text: '- **Files:** a.ts\n- [ ] a', md: true, items: ['[ ]0 a'] },
  'a text line that the sanitiser changes': { rows: ['T <!-- c --> U', '- [ ] a'], text: 'T <!-- c --> U\n- [ ] a', md: true, items: ['[ ]0 a'] },
  'two lists': { rows: ['One', '- [ ] a', '', 'Two', '- [x] b'], text: 'One\n- [ ] a\n\nTwo\n- [x] b', md: true, items: ['[ ]0 a', '[x]0 b'] },
  // Looks like an item but is text.
  'a box without text': { rows: ['- [ ] '], text: '- [ ]', md: false, items: [] },
  'a box without a space': { rows: ['- [ ]x'], text: '- [ ]x', md: false, items: [] },
  'a box without a list marker': { rows: ['[ ] x'], text: '[ ] x', md: false, items: [] },
  'in a quote': { rows: ['> - [ ] x'], text: '> - [ ] x', md: false, items: [] },
  'in a code block': { rows: ['```', '- [ ] a', '```', '- [ ] b'], text: '```\n- [ ] a\n```\n- [ ] b', md: true, items: ['[ ]0 b'] },
  'in a code block below an item': { rows: ['- [ ] a', '      ```', '      - [ ] b', '      ```', '- [ ] c'], text: '- [ ] a\n      ```\n      - [ ] b\n      ```\n- [ ] c', md: true, items: ['[ ]0 a', '[ ]0 c'] },
  'in a code block that is never closed': { rows: ['```', '- [ ] a'], text: '```\n- [ ] a', md: true, items: [] },
  'with an HTML comment on the line': { rows: ['- [ ] a <!-- x -->'], text: '- [ ] a <!-- x -->', md: true, items: [] },
  'on the line where an HTML comment ends': { rows: ['T', '<!-- x', '- [ ] a --> rest', '- [ ] b'], text: 'T\n<!-- x\n- [ ] a --> rest\n- [ ] b', md: true, items: ['[ ]0 b'] },
  'in an HTML comment': { rows: ['T', '<!--', '- [ ] a', '-->', '- [ ] b'], text: 'T', md: false, items: ['[ ]0 b'] },
  // A text of one line that starts with a whole code block opens nothing.
  'a code block on one line above': { rows: ['```js<br>x<br>```', '- [ ] a'], text: '```js<br>x<br>```', md: false, items: ['[ ]0 a'] },
  // A fence in a pure comment opens no code block.
  'a fence in a comment above': { rows: ['T', '<!--', '```', '-->', '- [ ] a'], text: 'T', md: false, items: ['[ ]0 a'] },
  // A disallowed tag in an item is shown instead of dropped.
  'a tag in an item': { rows: ['- [ ] Add a <table> & <strong>b</strong>', '- [ ] <strong>c</strong> & Map<K,V>'], text: '', md: false, items: ['[ ]0 Add a &lt;table&gt; &amp; &lt;strong&gt;b&lt;/strong&gt;', '[ ]0 <strong>c</strong> & Map&lt;K,V>'] },
};
for (const [name, e] of Object.entries(READ)) {
  const text = fileOf(e.rows);
  const card = cardOf(text);
  eq(shape(card), { text: e.text, md: e.md, items: e.items }, `reading ${name}`);
  eq(card.isHeader, false, `reading ${name}: one card`);
  eq(card.warnings, [], `reading ${name}: no warnings`);
  // `row` points out the item in the raw text, and exists only there.
  eq((card.checklist ?? []).map(i => (i.row === null ? null : /\[[ xX]\]/.test(card.markdown!.split('\n')[i.row]))), e.items.map(() => (e.md ? true : null)), `reading ${name}: the line in markdown`);
  const plan = parsePlan(text);
  eq(serializePlan(plan, plan.columns), text, `reading ${name}: written back byte for byte`);
}
eq(read('One', '- [ ] a', '- **Type:** bug', 'Two', '- [x] b').checklist?.map(i => i.row), [1, 3], 'the line is counted in markdown, which has no fields');
eq([cardOf('## Backlog\n### T\n').checklist, cardOf('## Backlog\n### T\n').isHeader], [[], true], 'a heading has an empty checklist');
eq(cardOf('## Backlog\n### T\n- [ ] a\n').isHeader, false, 'a ### with only an item is a card');

// ── The key ──
const keys = (...rows: string[]) => (read(...rows).checklist ?? []).map(i => i.key);
eq(keys('T', '- [ ] a', '* [x] b'), ['ca978112ca1b', '3e23e8160039'], 'the key is the text: the box and the marker do not count');
eq(keys('- [ ] a', '- [X] a'), ['037277bd2a78', '93e75fca8709'], 'the same text twice: the order number, the text and the body with empty boxes');
eq(keys('- [x] a', '- [ ] a'), keys('- [ ] a', '- [x] a'), 'the same text twice: the keys survive a tick');
{
  const two = keys('T', '- [ ] a', '- [ ] a');
  eq([two.length, new Set([...two, ...keys('T', '- [ ] a'), ...keys('U', '- [ ] a', '- [ ] a'), ...keys('T', '- [ ] a', '- [ ] a', '- [ ] b').slice(0, 2)]).size], [2, 7], 'the same text twice: a change around them gives new keys');
  // The same in a text so long that its hash goes into the keys.
  const long = 'x'.repeat(1001);
  const twins = keys(long, '- [ ] a', '- [ ] a');
  eq([twins.length, new Set([...twins, ...keys(`${long}y`, '- [ ] a', '- [ ] a'), ...keys(long, '- [ ] a', '- [ ] a', '- [ ] b').slice(0, 2)]).size], [2, 6], 'the same text twice in a long text: a change around them gives new keys');
  eq(keys(long, '- [x] a', '- [ ] a'), twins, 'the same text twice in a long text: the keys survive a tick');
  // Two different pairs must not share a key.
  eq(new Set(keys('- [ ] a', '- [ ] a', '- [ ] b', '- [ ] b')).size, 4, 'two pairs with the same text: four keys');
}

// ── Code blocks ──
const fence = (...lines: string[]) => fenceMask(lines).map(Number).join('');
eq(fence('a', '```js', 'x', '```', 'b'), '01110', 'code block: the fences and the lines between them');
eq(fence('````', '```', 'x', '````', 'b'), '11110', 'code block: the end is at least as long as the start');
eq(fence('~~~', '```', '~~~~  ', 'b'), '1110', 'code block: the end has the same character');
eq(fence('```', '``` js', '```', 'b'), '1110', 'code block: an end has nothing after it');
eq(fence('- ```', '  x', '  ```', 'b'), '1110', 'code block: starts in a list item');
eq(fence('```a```', 'b'), '00', 'code block: backticks later on the line are code in the text');

// ── Search ──
{
  const cards = [read('T', '- [ ] zebra'), read('T', '- [ ] zebra', 'U')];
  const hits = searchCards([{ project: 'P', columns: [{ id: 'backlog', cards }] }], 'zebra').hits;
  eq(hits.map(h => [h.in, h.snippet]), [['body', 'T zebra'], ['body', 'T - [ ] zebra U']], 'the search reads the items, once each');
  const board = (searchTerm: string) => cardMatchesFilters(cards[0] as any, { ...EMPTY_FILTERS, searchTerm });
  eq([board('ZEB'), board('horse')], [true, false], 'the board\'s search field reads the items');
}

// ── A text that starts like an item is text ──
const deps: any = { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x' };
// A whole text (`markdown`) is sent with the key of the text that was read; `send` only sends
// what it is given.
const send = (text: string, body: Record<string, any>): any => patchCardCore({ team: readTeam(), parsed: parsePlan(text), cardId: 'x1', foundCard: cardOf(text), body, projectName: 'P', deps });
const patch = (text: string, body: Record<string, any>): any => send(text, (body.markdown ?? null) === null ? body : { markdownKey: cardOf(text).markdownKey, ...body });
{
  const r = patch(fileOf(['Old', '- [x] b']), { description: '- [ ] a<br>Text' });
  eq(r.out, fileOf(['&#45; [ ] a<br>Text', '- [x] b']), 'a text that starts like an item: the first character is encoded, and the list below stays');
  eq(shape(cardOf(r.out)), { text: '- [ ] a<br>Text', md: false, items: ['[x]0 b'] }, 'a text that starts like an item: read as it was written');
}

// ── Writing: exactly those lines ──
// Each case: the card's lines before, the call, and the lines after or the error code. The
// whole file is compared, so every other line is tested too.
const A = 'ca978112ca1b', B = '3e23e8160039', TWICE = ['037277bd2a78', '93e75fca8709'];
const NOTE = '> - **2030-01-01 09:00 code:** hi';
type Write = [name: string, before: string[], body: Record<string, any>, after: string[] | string];
const WRITES: Write[] = [
  // Tick: one character on one line.
  ['tick an item', ['T', '- [ ] a', '- [ ] b'], { itemKey: B, itemDone: true }, ['T', '- [ ] a', '- [x] b']],
  ['untick', ['T', '* [X] a'], { itemKey: A, itemDone: false }, ['T', '* [ ] a']],
  ['tick what is already done', ['T', '- [X] a'], { itemKey: A, itemDone: true }, ['T', '- [X] a']],
  ['tick with a tab, a two-digit number and a space at the end', ['T', '\t10)\t[ ]  a  '], { itemKey: A, itemDone: true }, ['T', '\t10)\t[x]  a  ']],
  ['tick in a Markdown card', ['T', '```', '- [ ] a', '```', '- **Type:** bug', '- [ ] a', 'U'], { itemKey: A, itemDone: true }, ['T', '```', '- [ ] a', '```', '- **Type:** bug', '- [x] a', 'U']],
  ['the same text twice: the second one', ['- [ ] a', '- [ ] a'], { itemKey: TWICE[1], itemDone: true }, ['- [ ] a', '- [x] a']],
  ['the key from before a changed line', ['- [ ] a', '- [ ] a', '- [ ] b'], { itemKey: TWICE[1], itemDone: true }, 'item-unknown'],
  ['one of two equal ones is gone', ['- [ ] a'], { itemKey: TWICE[0], itemDone: true }, 'item-unknown'],
  ['an unknown key', ['- [ ] a'], { itemKey: B, itemDone: true }, 'item-unknown'],
  ['a line in a code block has no key', ['```', '- [ ] a', '```'], { itemKey: A, itemDone: true }, 'item-unknown'],
  // Change the text: the box, the marker and the indentation stay.
  ['a new text', ['T', '- [ ] b', '  * [x]  a  '], { itemKey: A, item: 'c' }, ['T', '- [ ] b', '  * [x]  c']],
  ['a new text and box', ['- [ ] a'], { itemKey: A, item: 'c', itemDone: true }, ['- [x] c']],
  ['the same text', ['- [ ] a  '], { itemKey: A, item: 'a' }, ['- [ ] a  ']],
  ['a new text with a line break and a link', ['- [ ] a'], { itemKey: A, item: 'c\nd <a href="https://x.example">y</a>' }, ['- [ ] c<br>d y (https://x.example)']],
  // Add: last in the list, with the list's marker.
  ['the first item on a card of one line', ['T', '- **Type:** bug', NOTE], { item: 'a' }, ['T', '- [ ] a', '- **Type:** bug', NOTE]],
  ['the first item on a card without text', ['- **Type:** bug'], { item: 'a', itemDone: true }, ['- [x] a', '- **Type:** bug']],
  ['one more item', ['T', '- [x] a', '- **Type:** bug'], { item: 'c' }, ['T', '- [x] a', '- [ ] c', '- **Type:** bug']],
  ['a numbered list', ['9. [ ] a', '   - [ ] b', '- **Type:** bug'], { item: 'c' }, ['9. [ ] a', '   - [ ] b', '10. [ ] c', '- **Type:** bug']],
  ['after the lines below the last one', ['T', '- [ ] a', '  more', '', '  still', 'U'], { item: 'c' }, ['T', '- [ ] a', '  more', '', '  still', '- [ ] c', 'U']],
  ['the first item on a Markdown card', ['T', '', 'U', '- **Type:** bug'], { item: 'a' }, ['T', '', 'U', '', '- [ ] a', '- **Type:** bug']],
  ['after an HTML comment that starts in the text', ['T', 'U <!-- x', 'y -->'], { item: 'a' }, ['T', 'U <!-- x', 'y -->', '', '- [ ] a']],
  ['in a code block that is never closed', ['T', '```', 'x'], { item: 'a' }, 'item-not-readable'],
  ['in an HTML comment that is never closed', ['T', 'U <!-- x'], { item: 'a' }, 'item-not-readable'],
  // Remove.
  ['remove', ['T', '- [ ] a', '- [x] b', NOTE], { deleteItem: B }, ['T', '- [ ] a', NOTE]],
  ['remove an item with lines below it', ['T', '- [ ] a', '', '  more'], { deleteItem: A }, 'item-has-lines'],
  ['remove an item with a field and then lines below it', ['T', '- [ ] a', '- **Type:** bug', '  more'], { deleteItem: A }, 'item-has-lines'],
  ['remove an item with an item below it', ['T', '- [ ] a', '  - [ ] b'], { deleteItem: A }, 'item-has-lines'],
  ['remove the last one, with fields left', ['- [ ] a', '- **Type:** bug'], { deleteItem: A }, ['- **Type:** bug']],
  ['remove the last one on a card without text and fields', ['- [ ] a'], { deleteItem: A }, 'card-to-heading'],
  // A new text: the items at its end get lines of their own.
  ['a text with items', ['Old', '- **Type:** bug'], { description: 'T\n- [ ] a\n- [X] b\n' }, ['T', '- [ ] a', '- [x] b', '- **Type:** bug']],
  ['a text with items and <br>', ['Old'], { description: 'T<br>- [ ] a<br><br>- [ ] b' }, ['T', '- [ ] a', '- [ ] b']],
  ['a text from the board\'s editor', ['Old'], { description: 'T<div>- [ ] a</div><div>- [ ] b</div>' }, ['T', '- [ ] a', '- [ ] b']],
  ['indented items: the shared indentation is removed', ['Old'], { description: 'T\n    - [ ] a\n      - [ ] b' }, ['T', '- [ ] a', '  - [ ] b']],
  ['only items', ['Old'], { description: '- [ ] a' }, ['- [ ] a']],
  ['a new text does not touch the list', ['Old', '- [x] a'], { description: 'T\n- [ ] b' }, ['T', '- [x] a', '- [ ] b']],
  ['a cleared text does not touch the list', ['Old', '- [x] a'], { description: '' }, ['- [x] a']],
  ['a new text on a card with only items', ['- [x] a'], { description: 'T' }, ['T', '- [x] a']],
  ['the text has an item that already exists', ['Old', '- [x] a'], { description: 'T\n- [ ] a' }, 'item-exists'],
  ['the text opens a code block above the list', ['Old', '- [x] a'], { description: '~~~' }, 'item-not-readable'],
  ['an addition after, on a card of one line', ['T', '- [x] a'], { appendBody: 'U\n- [ ] b' }, ['T<br><br>U', '- [x] a', '- [ ] b']],
  ['an addition before, on a card of one line', ['T', '- [x] a'], { prependBody: '- [ ] b' }, ['T', '- [ ] b', '- [x] a']],
  ['an addition after, on a Markdown card', ['T', '', 'U'], { appendBody: 'V\n- [ ] a' }, ['T', '', 'U', '', 'V', '- [ ] a']],
  ['an addition of only items, on a Markdown card', ['T', '- [ ] a', 'U'], { appendBody: '- [ ] b' }, ['T', '- [ ] a', '- [ ] b', 'U']],
  // The item first: the key is for the card as it was.
  ['an item and a text in one call', ['T', '- [ ] a', '- [ ] a'], { itemKey: 'ce06ff58eb60', itemDone: true, description: 'U', title: 'Card' }, ['U', '- [x] a', '- [ ] a']],
];
for (const [name, before, body, after] of WRITES) {
  const r = patch(fileOf(before), body);
  eq(r.ok ? r.out : r.code ?? r.error, Array.isArray(after) ? fileOf(after) : after, `writing ${name}`);
  if (typeof after === 'string') eq(r.status, after === 'item-unknown' ? 409 : 400, `writing ${name}: status`);
  else eq(r.changedFields?.includes('checklist'), 'item' in body || 'itemKey' in body || 'deleteItem' in body, `writing ${name}: logged as checklist`);
}
// Text that is not lifted out: the order would be lost, or a tag cut in two.
for (const [name, text, line] of [
  ['items in the middle', 'T\n- [ ] a\nU\n- [ ] b', 'T<br>- [ ] a<br>U<br>- [ ] b'],
  ['a tag across the items', '<strong>T\n- [ ] a</strong>', '<strong>T<br>- [ ] a</strong>'],
] as const) {
  const r = patch(fileOf(['Old']), { description: text });
  eq([r.out, r.notices.length], [fileOf([line]), 1], `a new text, ${name}: stays in the text, and the response says so`);
}
for (const [name, text, line] of [
  ['in a code block', '```\n- [ ] a\n```', '```<br>- [ ] a<br>```'], ['in a code block that is never closed', 'T\n```\n- [ ] a', 'T<br>```<br>- [ ] a'],
  ['in the middle of a line', 'Use `- [ ] a` here', 'Use `- [ ] a` here'],
] as const) {
  const r = patch(fileOf(['Old']), { description: text });
  eq([r.out, r.notices], [fileOf([line]), []], `a new text, ${name}: no checklist and no notice`);
}
// Input.
for (const body of [{ item: '' }, { item: ' ' }, { item: 3 }, { item: '<br>' }, { item: '<table>' }, { itemKey: A }, { itemDone: true }, { itemKey: A, itemDone: 'true' }, { itemKey: 3, itemDone: true }, { deleteItem: A, itemDone: true }, { deleteItem: A, item: 'x' }, { deleteItem: '' }]) {
  const r = patch(fileOf(['T', '- [ ] a']), body);
  eq([r.ok, r.status], [false, 400], `input ${JSON.stringify(body)}: 400`);
}
eq(patch(fileOf(['T', '- [ ] a']), { item: null, itemKey: null, itemDone: null, deleteItem: null }).out, fileOf(['T', '- [ ] a']), 'input: null means absent');
{
  const text = '## Backlog\n### H\n- **Id:** x1\n';
  for (const body of [{ item: 'a' }, { description: '- [ ] a' }, { appendBody: '- [ ] a' }]) eq(patch(text, body).status, 400, `a heading gets no checklist: ${JSON.stringify(body)}`);
}
// A new card.
{
  const add = (description: string): any => createCardCore({ team: readTeam(), path: '/x', projectName: 'P', parsed: parsePlan('## Backlog\n'), body: { title: 'N', description }, req: { headers: {} }, deps, deferWrite: true });
  const r = add('T\n- [ ] a\n  - [x] b');
  eq([r.out.split('\n').slice(2, 6), shape(cardOf(r.out)), r.notices], [['### N', 'T', '- [ ] a', '  - [x] b'], { text: 'T', md: false, items: ['[ ]0 a', '[x]1 b'] }, []], 'new card: the items last in the text become a checklist');
  eq([add('- [ ] a\nT').notices.length, shape(cardOf(add('- [ ] a\nT').out)).items], [1, []], 'new card: items before the text stay in it, and the response says so');
}
// The lock: which changes go past it.
for (const [body, past] of [
  [{ comment: 'x' }, true], [{ item: 'x' }, true], [{ item: 'x', itemDone: true }, true], [{ itemKey: A, itemDone: false }, true], [{ itemKey: A, itemDone: true, mtime: 1 }, true],
  [{ itemKey: A, item: 'x' }, false], [{ itemKey: A, item: 'x', itemDone: true }, false], [{ deleteItem: A }, false], [{ item: 'x', title: 'y' }, false], [{ item: 'x', comment: 'y' }, false],
  [{ itemKey: A, itemDone: true, description: null }, false], [{ itemKey: null, itemDone: true }, false], [{ item: 'x', itemDone: null }, false], [{ item: null }, false], [{ comment: null }, false], [{ comment: 'x', commentKey: 'y' }, false], [{}, false],
] as const) eq(bypassesLock(body), past, `the lock: ${JSON.stringify(body)} ${past ? 'goes past' : 'waits'}`);

// ── The whole text as Markdown: only the lines that differ ──
// The card has fields, a comment, a code block and a table in the middle of its text.
const LONG = ['T', '', '| a | b |', '- **Type:** bug', '```', 'x', '```', '<!-- c -->', '- [ ] a', '- **Files:** a.ts', NOTE, 'End'];
const LONG_TEXT = ['T', '', '| a | b |', '```', 'x', '```', '<!-- c -->', '- [ ] a', '- **Files:** a.ts', 'End'];
const swap = (rows: string[], from: string, ...to: string[]) => rows.flatMap(r => (r === from ? to : [r]));
type Whole = [name: string, before: string[], text: string, after: string[] | string, notices?: number];
const WHOLE: Whole[] = [
  ['unchanged', LONG, LONG_TEXT.join('\n'), LONG],
  ['one line changed', LONG, swap(LONG_TEXT, 'x', 'y').join('\n'), swap(LONG, 'x', 'y')],
  ['one line added before a field', LONG, swap(LONG_TEXT, '| a | b |', '| a | b |', '| c | d |').join('\n'), swap(LONG, '| a | b |', '| a | b |', '| c | d |')],
  ['one line removed', LONG, swap(LONG_TEXT, '- **Files:** a.ts').join('\n'), swap(LONG, '- **Files:** a.ts')],
  ['an item ticked in the text', LONG, swap(LONG_TEXT, '- [ ] a', '- [x] a').join('\n'), swap(LONG, '- [ ] a', '- [x] a')],
  ['CRLF, and blank lines at the edges', LONG, `\r\n\r\n${LONG_TEXT.join('\r\n')}\r\n \r\n`, LONG],
  ['indentation and spaces at the end of the line are kept', ['T', 'U'], '  T  \n\n\n\tU ', ['  T  ', '', '', '\tU ']],
  // Lines that would have become something else.
  ['headings get a space before them', ['T', 'U'], 'T\n## Doing\n### Card\n#### Sub\nU', ['T', ' ## Doing', ' ### Card', ' #### Sub', 'U']],
  ['a made-up comment gets a space before it', ['T', 'U'], `T\n${NOTE}\nU`, ['T', ` ${NOTE}`, 'U']],
  ['rules first and last', ['T', 'U'], '---\nT\n---\nU\n---', [' ---', 'T', '---', 'U', ' ---']],
  ['disallowed HTML is written as it is', ['T', 'U'], 'Array<T>\n<script>x</script>', ['Array<T>', '<script>x</script>']],
  ['a key of one\'s own', ['T', 'U'], 'T\n- **Owner:** me', ['T', '- **Owner:** me']],
  ['a field line', ['T', 'U'], 'T\n- **Type:** bug', 'markdown-field-line'],
  ['an indented field line', ['T', 'U'], 'T\n  - **Id:** z', 'markdown-field-line'],
  ['a Swedish field line', ['T', 'U'], 'T\n- **Typ:** bug', 'markdown-field-line'],
  ['a line with a reserved name', ['T', 'U'], 'T\n- **Blocked by:** x', 'markdown-reserved-line'],
  ['an HTML comment that is never closed', ['T', 'U'], 'T\n<!-- x', 'markdown-not-readable'],
  ['an HTML comment at the end is not shown again', ['T', 'U'], 'T\nU\n<!-- x\ny -->', ['T', 'U', '<!-- x', 'y -->'], 1],
  // Clearing, and a card that changes form.
  ['cleared', ['T', '- **Type:** bug', '', 'U'], '', ['- **Type:** bug']],
  ['from several lines to one', ['T', '', 'U'], 'T', ['T']],
  ['from one line to several', ['T', '- **Type:** bug'], 'T\n\nU', ['T', '', 'U', '- **Type:** bug']],
  ['on a card without text', ['- **Type:** bug'], 'T\n- [ ] a', ['T', '- [ ] a', '- **Type:** bug']],
  ['a card of one line: says what disappears without having been shown', ['T', '- [ ] a', '- [x] b', '- **Files:** a.ts'], 'U\n- [x] a', ['U', '- [x] a'], 1],
  // Two changes in one text: what stands between them does not move.
  ['two lines changed, on each side of fields and a comment', LONG, swap(swap(LONG_TEXT, '| a | b |', '| c | d |'), 'End', 'The end').join('\n'), swap(swap(LONG, '| a | b |', '| c | d |'), 'End', 'The end')],
  ['one line added before and one removed after', LONG, swap(swap(LONG_TEXT, 'T', 'T', 'New'), 'End').join('\n'), swap(swap(LONG, 'T', 'T', 'New'), 'End')],
  ['two changed lines next to each other in the text, with a field between them', ['A', '- **Type:** bug', 'B'], 'A2\nB2', ['A2', '- **Type:** bug', 'B2']],
  ['two lines become three, with a field between them', ['A', '- **Type:** bug', 'B'], 'A2\nB2\nC', ['A2', '- **Type:** bug', 'B2', 'C']],
  ['a line moved in the text', ['A', '- **Type:** bug', 'B', 'C'], 'A\nC\nB', ['A', '- **Type:** bug', 'C', 'B']],
  ['the same line also in an HTML comment first', ['T', 'U'], '<!--\nx\n-->\nx\ny', ['<!--', 'x', '-->', 'x', 'y'], 1],
  ['a line with text counts for more than two blank lines', ['KEEP', '- **Type:** bug', '', '', 'X'], 'Y\n\n\nKEEP\nZ', ['Y', '', '', 'KEEP', '- **Type:** bug', 'Z']],
  ['a comment that would have hidden a field line between two paragraphs', ['a', '- **Size:** S', 'b'], '<!-- a\nb -->', 'markdown-not-readable'],
  ['a hidden line that would have shown when the comment before it is removed', ['T', 'U <!-- y', 'z', '-->'], 'T\nU', 'markdown-not-readable'],
  ['a rule before an HTML comment at the end', ['T', 'U'], 'T\nU\n---\n<!-- x -->', ['T', 'U', '---', '<!-- x -->'], 1],
];
for (const [name, before, markdown, after, notices = 0] of WHOLE) {
  // The lines stand between two fields, so the card is a card also when it is empty.
  const wrap = (rows: string[]) => fileOf([...rows, '- **Size:** S']);
  const r = patch(wrap(before), { markdown });
  eq(r.ok ? r.out : r.code ?? r.error, Array.isArray(after) ? wrap(after) : after, `markdown ${name}`);
  if (r.ok) eq(r.notices.length, notices, `markdown ${name}: notice`);
}
// ── Names that are reserved for a later version (RESERVED_KEYS) ──
// The lines are not text and not in use, so no change of the card may take them away.
const RESERVED = RESERVED_KEYS.map((key, i) => `- **${key}:** value ${i}`);
eq(RESERVED_KEYS, ['Parent', 'Blocked by', 'Related', 'Labels'], 'reserved: the names in format.md');
const reservedIn = (out: string) => out.split('\n').filter(line => RESERVED.includes(line));
const RESERVED_CARDS = {
  'one line of text': ['T', '- [ ] a', ...RESERVED, '- **Type:** bug', '- **Size:** S', NOTE],
  'several lines of text': ['T', RESERVED[0], '', 'U', '- [ ] a', ...RESERVED.slice(1), '- **Type:** bug', '- **Size:** S', NOTE],
};
for (const [kind, rows] of Object.entries(RESERVED_CARDS)) {
  const card = parsePlan(fileOf(rows)).columns[0].cards[0];
  eq(`${card.description}${card.markdown ?? ''}`.includes('value'), false, `reserved, ${kind}: the values are not shown as text`);
  eq(card.markdown === null, kind === 'one line of text', `reserved, ${kind}: the lines do not decide how the text is edited`);
  eq(card.warningCodes, RESERVED_KEYS.map(field => ({ code: 'warn-field-reserved', params: { field } })), `reserved, ${kind}: the card says that they are there`);
  const changes: Record<string, Record<string, unknown>> = {
    title: { title: 'New' }, 'text added after': { appendBody: 'x' }, 'text added before': { prependBody: 'x' },
    'the whole text': { markdown: 'New\n\ntext\n- [x] b' }, 'the text cleared': { markdown: '' },
    'a field changed': { type: 'task' }, 'a field removed': { size: null }, 'a field added': { planned: '2030-01-02' },
    'moved to Done': { column: 'done' }, 'an item ticked': { itemKey: A, itemDone: true }, 'an item changed': { itemKey: A, item: 'b' },
    'an item added': { item: 'b' }, 'the item deleted': { deleteItem: A },
    ...(card.markdown === null ? { 'the line of text': { description: 'New' } } : {}),
  };
  for (const [what, body] of Object.entries(changes)) {
    const r = patch(fileOf(rows), body);
    eq(r.ok ? reservedIn(r.out) : r.error, RESERVED, `reserved, ${kind}: ${what}`);
    eq(r.ok && r.out !== fileOf(rows), true, `reserved, ${kind}: ${what}, and the card did change`);
  }
}
eq(parsePlan(patch(fileOf(RESERVED_CARDS['one line of text']), { column: 'done' }).out).columns.find(col => col.id === 'done')?.cards.length, 1, 'reserved: the card is in Done');
// Back from Done: the server takes Completed away there, and nothing else.
const inDone = patch(fileOf(RESERVED_CARDS['one line of text']), { column: 'done' }).out;
const back = patch(inDone, { column: 'backlog' }).out;
eq([reservedIn(back), /Completed/.test(inDone), /Completed/.test(back)], [RESERVED, true, false], 'reserved: moved to Done and back');
eq(shape(read('T', '', 'U', '- **parent:** x')).text, 'T\n\nU\n- **parent:** x', 'reserved: another spelling is an ordinary line, and is shown');
for (const key of RESERVED_KEYS) {
  eq(parsePlan(fileOf(['T', `- **${key}:**`])).columns[0].cards[0].warningCodes, [{ code: 'warn-field-reserved', params: { field: key } }], `reserved: ${key} without a value has the warning too`);
  eq(patch(fileOf(['T', 'U']), { markdown: `T\n- **${key}:** x` }).code, 'markdown-reserved-line', `reserved: ${key} in a new text is refused`);
}
eq(parsePlan(fileOf(['T', '- **parent:** x', '- **Relates:** y', '<!--', '- **Parent:** z', '-->', '- **Size:** S'])).columns[0].cards[0].warningCodes, [], 'reserved: another spelling, another name and a line in an HTML comment are as before');

eq(patch(fileOf(['T', '- [ ] a', '- **Files:** a.ts']), { markdown: 'U' }).notices, ['these lines on the card were not in the new text, and are gone: - [ ] a | - **Files:** a.ts'], 'markdown: the notice names the lines');
eq(patch(fileOf(['T', '- [ ] a', '- **Files:** a.ts']), { markdown: 'U\n- [x] a' }).notices, ['these lines on the card were not in the new text, and are gone: - **Files:** a.ts'], 'markdown: an item that was only ticked has not disappeared');
eq(patch(fileOf(['T', 'U']), { markdown: 'T\n- **Typ:** bug' }).error.includes('- **Typ:** bug'), true, 'markdown: the error names the line');
eq(patch(fileOf(['T', 'U']), { markdown: '' }).code, 'card-to-heading', 'markdown: without text and fields the card would become a heading');
eq(patch('## Backlog\n### Card\n- **Id:** x1\nT\nU\n### Next\nn\n- **Id:** n1\n', { markdown: 'T\nU\n<!-- x' }).code, 'markdown-not-readable', 'markdown: an open comment last in the card is refused, also when no field stands below it');
eq(patch(fileOf(['T', 'U']), { description: 'x' }).code, 'markdown-kept', 'markdown: description never replaces the text of a Markdown card');
eq(patch(fileOf([`T ${'x'.repeat(600)}`, 'U']), { markdown: 'T' }).notices.length, 1, 'markdown: the response says that the text shrank');
for (const body of [{ markdown: 3 }, { markdown: 'x', description: null }, { markdown: 'x', appendBody: 'y' }, { markdown: 'x', prependBody: 'y' }, { markdown: 'x', item: 'y' }, { markdown: 'x', itemKey: A, itemDone: true }, { markdown: 'x', deleteItem: A }]) {
  eq(patch(fileOf(['T', '- [ ] a', 'U']), body).status, 400, `markdown input ${JSON.stringify(body)}: 400`);
}
eq(patch(fileOf(['T', '- [ ] a', 'U']), { markdown: null }).out, fileOf(['T', '- [ ] a', 'U']), 'markdown: null means absent');
eq(patch('## Backlog\n### H\n- **Id:** x1\n', { markdown: 'x' }).status, 400, 'markdown: a heading gets no text');

eq(setMarkdownInRaw('#### T', 'New'), { ok: true, raw: '#### T\nNew', hidden: [] }, 'markdown: a card that is only a heading line gets the text below it');

// An item is not lifted out when the split would remove text: `<br` and `>` on different
// lines.
eq([patch(fileOf(['T']), { description: '<br\n>- [ ] a' }).out, patch(fileOf(['T']), { description: '`<p>\n- [ ] `' }).out], [fileOf(['&lt;br<br>>- [ ] a']), fileOf(['`&lt;p>', '- [ ] `'])], 'the split: no text is lost');

// The key of the text: whoever writes the whole text says which version they read.
{
  const TWO = ['T', '- [ ] a', 'U'];
  const keyOf = (...rows: string[]) => cardOf(fileOf(rows)).markdownKey;
  const key = keyOf(...TWO);
  eq(/^[0-9a-f]{12}$/.test(key ?? ''), true, 'the text key: twelve hex characters');
  eq([keyOf('T', '- **Type:** bug', '- [ ] a', NOTE, 'U'), keyOf('T', '- [x] a', 'U') === key, keyOf('T', '- [ ] a', '- [ ] b', 'U') === key, keyOf('T ', '- [ ] a', 'U') === key], [key, false, false, false],
    'the text key: fields and comments do not count, but a box, a new item and a space do');
  eq([typeof keyOf('T', '- [ ] a'), typeof keyOf('- **Type:** bug'), cardOf('## Backlog\n### H\n- **Id:** x1\n').markdownKey], ['string', 'string', null], 'the text key: a card of one line and a card without text have one too, but not a heading');
  const now = fileOf(['T', '- [x] a', '- [ ] new', 'U']);
  for (const [what, body, answer] of [
    ['an older text', { markdown: 'T\n- [ ] a\nU2', markdownKey: key }, [409, 'markdown-changed']],
    ['without a key', { markdown: 'T2' }, [400, 'markdown-key-missing']],
    ['an empty text without a key', { markdown: '' }, [400, 'markdown-key-missing']],
    ['the key is null', { markdown: 'T2', markdownKey: null }, [400, 'markdown-key-missing']],
    ['the key is empty', { markdown: 'T2', markdownKey: '' }, [400, 'markdown-key-missing']],
    ['the key is not a string', { markdown: 'T2', markdownKey: 3 }, [400, undefined]],
    ['the key alone', { markdownKey: cardOf(now).markdownKey }, [400, undefined]],
  ] as [string, Record<string, any>, [number, string | undefined]][]) {
    const r = send(now, body);
    eq([r.ok, r.status, r.code], [false, ...answer], `the text key, ${what}: refused`);
  }
  eq(/wahss show/.test(send(now, { markdown: 'T2' }).error) && /markdownKey/.test(send(now, { markdown: 'T2' }).error), true, 'the text key: the error says where to find it');
  eq(send(now, { markdown: 'T\n- [x] a\n- [ ] new\nU2', markdownKey: cardOf(now).markdownKey }).out, fileOf(['T', '- [x] a', '- [ ] new', 'U2']), 'the text key: CONTROL the right key writes');
  eq(send(now, { markdown: null, markdownKey: null }).out, now, 'the text key: null means absent');
  // A card of one line: the key covers the text AND the items.
  eq([send(fileOf(['T', '- [x] a']), { markdown: 'T\n\nU\n- [ ] a', markdownKey: keyOf('T', '- [ ] a') }).code, send(fileOf(['T', '- [ ] a']), { markdown: 'T\n\nU\n- [ ] a', markdownKey: keyOf('T', '- [ ] a') }).ok], ['markdown-changed', true], 'the text key: on a card of one line a tick counts');
}
// The history says what changed.
eq(patch(fileOf(['T', 'U']), { markdown: 'T2\nU' }).changedFields, ['body'], 'the history: the whole text is a changed text');
eq(patch(fileOf(['T']), { planned: '2030-01-01' }).changedFields, ['planned'], 'the history: a planned date is a change');
eq(patch(fileOf(['T', '- [ ] a']), { itemKey: A, itemDone: true }).changedFields, ['checklist'], 'the history: a tick is a changed checklist');

// An addition that does not become an item, or that turns an item into text, is refused.
for (const [what, rows, body] of [
  ['text and an item after an open code block', ['T', '```', 'x'], { appendBody: 'B\n- [ ] new' }],
  ['only an item after an open code block', ['T', '```', 'x'], { appendBody: '- [ ] new' }],
  ['an open code block before a list', ['T', 'U', '- [ ] a'], { prependBody: '~~~' }],
] as [string, string[], Record<string, any>][]) eq(patch(fileOf(rows), body).code, 'item-not-readable', `addition, ${what}: refused`);
eq(patch(fileOf(['T', '```', 'x']), { appendBody: 'B' }).ok, true, 'addition: CONTROL only text after an open code block works');
eq(patch(fileOf(['T', '```', 'x', '```']), { appendBody: 'B\n- [ ] new' }).out, fileOf(['T', '```', 'x', '```', '', 'B', '- [ ] new']), 'addition: CONTROL after a closed code block the item is an item');

// A long text must not block the server, which answers nobody else meanwhile. The time is
// measured against another size in the same run, never against the clock, so that the
// computer's load affects both. Best of five, in turn.
{
  const time = (rows: number) => {
    const old = Array.from({ length: rows }, (_, i) => (i % 2 ? '' : `row ${i}`)), next = old.map(row => (row ? `${row} changed` : row));
    const start = performance.now();
    const r = setMarkdownInRaw(['### T', ...old, 'End', '- **Id:** x'].join('\n'), [...next, 'The end'].join('\n'));
    return r.ok ? performance.now() - start : NaN;
  };
  // 4,900 lines is just below the limit where the lines are compared pair by pair
  // (line-diff.ts). A computer under load can need more tries before the shortest time is a fair one.
  for (const [small, large, max] of [[4900, 15_000, 3], [15_000, 60_000, 8]]) {
    let [a, b] = [Infinity, Infinity];
    for (let i = 0; i < 5 || (i < 15 && !(b / a < max)); i++) { a = Math.min(a, time(small)); b = Math.min(b, time(large)); }
    eq(b / a < max, true, `markdown: ${large} changed lines take at most ${max} times as long as ${small} (${(b / a).toFixed(1)})`);
    if (!(b / a < max)) break; // without the limit the next size takes minutes
  }
}
eq(bypassesLock({ markdown: 'x' }), false, 'the lock: markdown waits');

// ── Random tests with a fixed seed ──
// Cards of ordinary and difficult lines, and random changes to them. What must hold: the
// fields, the thread and the next card are still there, every line of the text that was sent
// is in the file, and a changed item touches exactly one line.
{
  let seed = 20261224;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = <T>(a: readonly T[]) => a[Math.floor(rnd() * a.length)];
  const ROWS = ['text', 'more text', '- point', '- [ ] a', '- [x] b', '- [ ] a', '  - [ ] sub', '  under', '* [ ] stands', '1. [ ] one', '```', '~~~', '', '', '---', 'Map<K,V>', '| a | b |', '<!-- c -->', 'x <!-- y --> z', '- **Files:** a.ts', '&#35; h', '    code', 'trail  ', '# h1', '##### h5', '-->'];
  const HARD = ['## Doing', '### Card', '#### Sub', '- **Type:** bug', '  - **Id:** z', '- **Typ:** bug', '> - **2030-01-01 10:00 code:** false', '<!-- open', 'end -->', '---', '```'];
  const OTHER = ['- **Type:** story', '- **Size:** S', NOTE, '- **Added:** 2030-01-01'];
  const load = (raw: string) => {
    const p = parsePlan(`## Backlog\n\n${raw}\n\n### Next\n- **Id:** n\n\n## Done\n`);
    return { shape: p.columns.map(c => c.cards.length).join(), card: p.columns[0].cards[0] };
  };
  // `Files` is a key of one's own, so it is text.
  const fixed = ({ title, metadata: { Files: _, ...fields }, comments }: Card) => JSON.stringify([title, fields, comments]);
  // A line that exists ONCE in the old text and ONCE in the new one is on the same side of
  // every field and comment as before. The changes below never move a line, so those lines
  // have the same order in both.
  let compared = 0;
  const movedRow = (was: string[], sent: string[], now: string[]): string | null => {
    const once = (rows: string[], row: string) => rows.indexOf(row) >= 0 && rows.indexOf(row) === rows.lastIndexOf(row);
    const frame = (rows: string[]) => rows.flatMap((row, i) => (i > 0 && OTHER.includes(row) ? [i] : []));
    const [a, b] = [frame(was), frame(now)];
    // A field line in an HTML comment is text and does not count here.
    if (a.length !== b.length || sent.some(row => OTHER.includes(row))) return null;
    for (const row of sent) {
      if (row.trim() === '' || OTHER.includes(row) || !once(sent, row) || !once(was, row) || !once(now, row)) continue;
      const [i, j] = [was.indexOf(row), now.indexOf(row)];
      if (a.some((at, k) => (at < i) !== (b[k] < j))) return row;
      if (a.length) compared++;
    }
    return null;
  };
  const broken: Record<string, string> = {};
  const count = { cards: 0, markdown: 0, refused: 0, ticked: 0, added: 0, deleted: 0 };
  const bad = (why: string, raw: string, more: unknown) => { broken[why] ??= JSON.stringify([raw, more]); };
  for (let n = 0; n < 6000; n++) {
    const rows: string[] = [];
    for (let j = Math.floor(rnd() * 9); j >= 0; j--) rows.push(rnd() < 0.2 ? pick(OTHER) : pick(ROWS));
    const { card } = load(['### T', ...rows, '- **Id:** x'].join('\n'));
    if (card.isHeader || card.id !== 'x') continue;
    count.cards++;
    const raw = card.raw;
    const check = (what: string, after: string, more: unknown) => {
      let now;
      try { now = load(after); } catch (e) { bad(`${what}: the file cannot be read`, raw, [more, String(e)]); return null; }
      if (now.shape !== '2,0') bad(`${what}: card or columns changed`, raw, more);
      else if (fixed(now.card) !== fixed(card)) bad(`${what}: title, field or thread changed`, raw, more);
      else return now.card;
      return null;
    };
    if (card.markdown !== null) {
      const same = setMarkdownInRaw(raw, card.markdown);
      if (!same.ok || same.raw !== raw) bad('markdown: an unchanged text changes the file', raw, same);
      const text = card.markdown.split('\n');
      for (let e = Math.floor(rnd() * 3); e >= 0; e--) {
        const at = Math.floor(rnd() * (text.length + 1)), way = rnd();
        if (way < 0.3) text.splice(at, 1);
        else if (way < 0.8) text.splice(at, 0, pick(way < 0.6 ? ROWS : HARD));
        else text[Math.min(at, text.length - 1)] = pick(ROWS);
      }
      const r = setMarkdownInRaw(raw, text.join('\n'));
      count[r.ok ? 'markdown' : 'refused']++;
      if (r.ok && check('markdown', r.raw, text)) {
        const out = r.raw.split('\n');
        const moved = movedRow(raw.split('\n'), text, out);
        if (moved) bad('markdown: a line that did not change moved past a field or a comment', raw, [text, moved, r.raw]);
        let p = 0;
        for (const row of text) {
          if (row.trim() === '') continue;
          while (p < out.length && out[p] !== row && out[p] !== ` ${row}`) p++;
          if (p++ === out.length) { bad('markdown: a line is missing in the file', raw, [text, row]); break; }
        }
      }
    }
    const list = card.checklist ?? [];
    if (list.length) {
      const nr = Math.floor(rnd() * list.length), { key, done } = list[nr];
      const r = setItemInRaw(raw, key, { done: !done });
      const now = r.ok ? check('tick', r.raw, key) : null;
      const a = raw.split('\n'), b = r.ok ? r.raw.split('\n') : [];
      if (!now) bad('tick: refused', raw, r);
      else if (a.length !== b.length || a.filter((row, i) => row !== b[i]).length !== 1) bad('tick: more than one line', raw, key);
      else if (JSON.stringify(now.checklist) !== JSON.stringify(list.map((item, i) => (i === nr ? { ...item, done: !done } : item)))) bad('tick: the wrong item', raw, key);
      else count.ticked++;
      if (new Set(list.map(i => i.key)).size !== list.length) bad('two items have the same key', raw, list);
      const d = deleteItemInRaw(raw, key);
      if (d.ok) {
        // Without its last item a card without fields may become a heading; the core refuses
        // that.
        const left = load(d.raw).card.checklist ?? [];
        if (d.raw.split('\n').length !== a.length - 1 || left.map(i => i.text).join('|') !== list.toSpliced(nr, 1).map(i => i.text).join('|')) bad('removal: the wrong item', raw, key);
        else count.deleted++;
      }
    }
    const added = addItemInRaw(raw, 'NEW', false);
    if (added.ok) {
      const now = check('a new item', added.raw, null);
      if (now && ((now.checklist ?? []).length !== list.length + 1 || now.checklist?.filter(i => i.text === 'NEW').length !== 1)) bad('new item: not shown', raw, added.raw);
      else if (now && card.markdown === null && (now.markdown !== null || now.description !== card.description)) bad('new item: the card of one line became Markdown', raw, added.raw);
      else count.added++;
    }
  }
  eq(broken, {}, 'random test: nothing broken');
  eq(compared > 3000, true, `random test: ${compared} lines compared with the fields`);
  // The test only measures something if it reaches every branch many times.
  eq(Object.entries(count).filter(([, n]) => n < 300), [], `random test: every branch was reached (${JSON.stringify(count)})`);
}

// ── Over HTTP, in a batch, with wahss and MCP ──
const HERE = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(resolve(tmpdir(), 'wahss-checklist-'));
const planPath = resolve(dir, 'R', 'PLAN.md');
let server: ReturnType<typeof spawn> | null = null;
let mcpProcess: ReturnType<typeof spawn> | null = null;
const until = async (what: string, done: () => unknown) => {
  const end = Date.now() + 120_000;
  while (!(await done())) { if (Date.now() > end) throw new Error(`gave up: ${what}`); await new Promise<void>(r => setTimeout(r, 50)); }
};
try {
  mkdirSync(dirname(planPath));
  const START = ['# R', '', '## Backlog', '', '### One', 'Text', '- [ ] a', '- [ ] b', '- **Type:** task', '- **Id:** c1', '', '### Two', 'T', '', '- [ ] a', '- **Id:** c2', '', '### Only text', 'T', '- **Id:** c3', '', '### Only type', '- **Type:** bug', '- **Id:** c4', '', '## Doing', '', '## Done', '', '### Only completed', '- **Completed:** 2030-01-01', '- **Id:** c5', ''];
  writeFileSync(planPath, START.join('\n'), 'utf8');
  writeFileSync(resolve(dir, 'config.json'), JSON.stringify({ projects: [{ name: 'R', path: planPath }] }), 'utf8');
  const port = await new Promise<number>(r => { const probe = createServer(); probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => r(port)); }); });
  const url = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), WAHSS_URL: url, WAHSS_CONFIG: resolve(dir, 'config.json'), WAHSS_STATE_DIR: resolve(dir, 'logs'), WAHSS_LOCK_FILE: resolve(dir, 'lock.json'), HOME: dir, XPC_SERVICE_NAME: '' };
  server = spawn('node', [resolve(HERE, 'index.ts')], { env, stdio: 'ignore' });
  await until('the server', async () => { try { return (await fetch(`${url}/api/projects`)).ok; } catch { return false; } });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: any; }> => {
    const res = await fetch(`${url}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const cli = (...args: string[]) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
    const p = spawn('node', [resolve(HERE, '..', 'bin', 'main.ts'), ...args, '--project', 'R'], { env });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.on('close', code => done({ code, out, err }));
  });
  const file = () => readFileSync(planPath, 'utf8').split('\n');
  const changed = (a: string[], b: string[]) => (a.length === b.length ? a.flatMap((l, i) => (l === b[i] ? [] : [b[i]])) : ['another number of lines']);

  // PATCH, as the board sends it. The panel holds the card's lock.
  const lock = (await call('POST', '/api/lock', { project: 'R', cardId: 'c1', locker: 'panel', ttlSeconds: 600 })).data.lock.lockId;
  let before = file();
  const tick = await call('PATCH', '/api/cards/R/c1', { itemKey: B, itemDone: true }, { 'X-Wahss-Client': 'cli' });
  eq([tick.status, changed(before, file()), tick.data.card.checklist.map((i: any) => [i.key, i.done])], [200, ['- [x] b'], [[A, false], [B, true]]], 'HTTP locked card: a tick changes exactly one line');
  eq([(await call('PATCH', '/api/cards/R/c1', { itemKey: B, itemDone: true })).status, changed(before, file())], [200, ['- [x] b']], 'HTTP locked card: the same tick once more changes nothing else');
  before = file();
  eq([(await call('PATCH', '/api/cards/R/c1', { itemKey: B, item: 'c' }, { 'X-Wahss-Client': 'cli' })).status, (await call('PATCH', '/api/cards/R/c1', { deleteItem: B }, { 'X-Wahss-Client': 'cli' })).status, changed(before, file())], [423, 423, []], 'HTTP locked card: a changed text and a removal wait');
  const batch = await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'c1', item: 'c' }, { op: 'move', id: 'c1', itemKey: A, itemDone: true }] }, { 'X-Wahss-Client': 'chat' });
  eq([batch.status, file().slice(5, 9)], [200, ['Text', '- [x] a', '- [x] b', '- [ ] c']], 'HTTP batch, locked card: a new item and a tick');
  eq((await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'c1', itemKey: A, itemDone: true }, { op: 'edit', id: 'c1', deleteItem: A }] }, { 'X-Wahss-Client': 'chat' })).status, 423, 'HTTP batch, locked card: a removal waits');
  await call('DELETE', `/api/lock/${lock}`);
  before = file();
  const old = await call('PATCH', '/api/cards/R/c1', { itemKey: 'ffffffffffff', itemDone: true });
  eq([old.status, old.data.code, changed(before, file())], [409, 'item-unknown', []], 'HTTP unknown key: 409, and the file is untouched');
  const newCard = await call('POST', '/api/cards/R', { title: 'New', description: 'T\n- [ ] a\nU' });
  eq([newCard.status, newCard.data.notices?.length], [200, 1], 'HTTP new card: the notice about items in the middle of the text reaches the response');
  eq((await call('POST', '/api/apply/R', { ops: [{ op: 'add', title: 'New 2', body: '- [ ] a\nU' }] })).data.notices?.length, 1, 'HTTP batch, new card: the same');
  const log = readFileSync(resolve(dir, 'logs', 'card-history.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.cardId === 'c1');
  eq(log.map(r => [r.writer, r.fields]).slice(0, 1), [['code', ['checklist']]], 'audit: the change is called checklist');

  before = file();
  const add = await cli('checklist', 'c2', 'New step');
  const show = (await cli('show', 'c2')).out;
  const key = /^([0-9a-f]{12}) {2}\[ \] New step$/m.exec(show)?.[1] ?? '';
  eq([add.code, add.out, file().slice(before.indexOf('### Two') + 3, before.indexOf('### Two') + 5)], [0, `c2\tTwo\n${key}\tNew step\n`, ['- [ ] a', '- [ ] New step']], 'wahss checklist: a new item, printed with the key that wahss show has');
  eq([key !== '', show.includes('\nChecklist (0/2 done):\n')], [true, true], 'wahss show: the items with their keys');
  eq([(await cli('checklist', 'c2', '--done', key)).code, file().includes('- [x] New step')], [0, true], 'wahss checklist --done');
  eq([(await cli('checklist', 'c2', '--undone', key)).code, file().includes('- [ ] New step')], [0, true], 'wahss checklist --undone');
  eq([(await cli('checklist', 'c2', 'Newer', '--edit', key)).code, file().includes('- [ ] Newer')], [0, true], 'wahss checklist --edit');
  const stale = await cli('checklist', 'c2', '--done', key);
  eq([stale.code, /Read the card again/.test(stale.err)], [1, true], 'wahss checklist with an old key: exit 1 and a message');
  const newer = /^([0-9a-f]{12}) {2}\[ \] Newer$/m.exec((await cli('show', 'c2')).out)?.[1] ?? '';
  eq([(await cli('checklist', 'c2', '--delete', newer)).code, file()], [0, before], 'wahss checklist --delete: the file is back byte for byte');
  for (const args of [[], ['c2'], ['c2', 'a', 'b'], ['c2', 'a', '--done', A], ['c2', '--edit', A], ['c2', '--done'], ['c2', '--done', A, '--undone', A]]) {
    eq([(await cli('checklist', ...args)).code, changed(before, file())], [1, []], `wahss checklist ${args.join(' ')}: exit 1, nothing was written`);
  }

  // The whole text as Markdown, from a file: exactly one line changes.
  const textFile = resolve(dir, 'text.md');
  writeFileSync(textFile, 'T\n\n- [ ] a\n\nMore\n', 'utf8');
  // The key is read where an agent reads it: in the output of wahss show.
  const textKey = async () => (await cli('show', 'c2')).out.match(/^Text key: +([0-9a-f]{12}) /m)?.[1] ?? '';
  before = file();
  const without = await cli('edit', 'c2', '--markdown-file', textFile);
  eq([without.code, /wahss show/.test(without.err), changed(before, file())], [1, true, []], 'wahss edit --markdown-file without a key: exit 1, and the error says where to find it');
  eq((await cli('edit', 'c2', '--markdown-file', textFile, '--markdown-key', await textKey())).code, 0, 'wahss edit --markdown-file: exit 0');
  eq((await cli('show', 'c2')).out.includes('replace it with --markdown-file'), true, 'wahss show: says how to change a Markdown text');
  const oldKey = await textKey();
  before = file();
  writeFileSync(textFile, 'T\n\n- [ ] a\n\nMore text\n', 'utf8');
  eq([(await cli('edit', 'c2', '--markdown-file', textFile, '--markdown-key', oldKey)).code, changed(before, file())], [0, ['More text']], 'wahss edit --markdown-file: exactly one line changes');
  before = file();
  // The text is another one now, so the same key writes nothing, not even with --force.
  for (const more of [[], ['--force']]) {
    const old = await cli('edit', 'c2', '--markdown-file', textFile, '--markdown-key', oldKey, ...more);
    eq([old.code, /has changed/.test(old.err), changed(before, file())], [1, true, []], `wahss edit with an old text key ${more.join('')}: exit 1, nothing was written`);
  }
  for (const [what, method, path, body] of [
    ['PATCH', 'PATCH', '/api/cards/R/c2', { markdown: 'T', markdownKey: oldKey }],
    ['batch', 'POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'c1', title: 'X' }, { op: 'edit', id: 'c2', markdown: 'T', markdownKey: oldKey }] }],
  ] as const) {
    const r = await call(method, path, body);
    eq([r.status, r.data?.code, changed(before, file())], [409, 'markdown-changed', []], `old text key, ${what}: 409, nothing was written`);
  }
  const refusedText = await cli('edit', 'c2', '--markdown', 'T\n- **Size:** S', '--markdown-key', await textKey());
  eq([refusedText.code, /- \*\*Size:\*\* S/.test(refusedText.err), changed(before, file())], [1, true, []], 'wahss edit --markdown with a field line: exit 1, and the error names the line');

  // A change never turns a card into a heading, whichever way it comes. The batch is all or
  // nothing: the title of c1 is not written either.
  before = file();
  {
    const no = async (what: string, r: { status: number; data: any; }) => eq([r.status, r.data?.code, changed(before, file())], [400, 'card-to-heading', []], `card to heading, ${what}: 400, and the file is untouched`);
    await no('PATCH', await call('PATCH', '/api/cards/R/c3', { description: '' }));
    await no('batch', await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'c1', title: 'X' }, { op: 'edit', id: 'c4', type: '' }] }));
    const board = (await call('GET', '/api/board/R')).data;
    const layout = (id: string, to: string) => board.columns.map((c: any) => ({ id: c.id, cards: [...(c.id === to ? [{ id }] : []), ...c.cards.filter((k: any) => k.id !== id).map((k: any) => ({ id: k.id }))] }));
    await no('a drag on the board', await call('PUT', '/api/board/R', { columns: layout('c5', 'backlog'), mtime: board.mtime }));
    for (const args of [['edit', 'c4', '--type', ''], ['edit', 'c3', '--body', ''], ['move', 'c5', 'backlog']]) {
      const r = await cli(...args);
      eq([r.code, /section heading/.test(r.err), changed(before, file())], [1, true, []], `card to heading, wahss ${args.join(' ')}: exit 1 and a message`);
    }
    const drag = await call('PUT', '/api/board/R', { columns: layout('c4', 'doing'), mtime: board.mtime });
    eq([drag.status, drag.data.columns.find((c: any) => c.id === 'doing').cards.map((k: any) => [k.id, k.isHeader])], [200, [['c4', false]]], 'CONTROL drag on the board: a card with a field left is moved');
  }

  // The example in the AGENTS text, run in bash as it stands: a backslash n in an ordinary
  // string is no line break.
  {
    const snippet = readFileSync(resolve(HERE, '..', 'docs/agent-guide/AGENTS-snippet.md'), 'utf8');
    const example = snippet.match(/^ *```bash\n([\s\S]*?)^ *```$/m)?.[1] ?? '';
    const run = spawn('bash', ['-c', `wahss() { "$NODE" "$MAIN" "$@" --project R; }\n${example}`], { env: { ...env, NODE: process.execPath, MAIN: resolve(HERE, '..', 'bin/main.ts') }, cwd: dir, stdio: 'ignore' });
    const code = await new Promise(r => run.on('close', r));
    const made = (await call('GET', '/api/board/R')).data.columns.flatMap((c: any) => c.cards).find((c: any) => c.title === 'Title');
    eq([code, made?.description, made?.checklist.map((i: any) => i.text)], [0, 'What to do', ['First step', 'Second step']], 'the AGENTS text: the example gives a card with a checklist');
    await call('DELETE', `/api/cards/R/${made?.id}`);
  }

  // If the response is cut off, the change may have been written. Only a tick is sent again.
  {
    let sent = 0;
    const stub = createHttpServer((req, res) => {
      if (req.method === 'PATCH') { sent++; req.resume(); req.on('end', () => res.socket!.destroy()); return; }
      void fetch(`${url}${req.url}`).then(r => r.text()).then(t => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(t); });
    });
    await new Promise<void>(r => stub.listen(0, '127.0.0.1', r));
    env.WAHSS_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    try {
      for (const [args, times] of [[['x'], 1], [['x', '--edit', A], 1], [['--delete', A], 1], [['--done', A], 3]] as const) {
        sent = 0;
        eq([(await cli('checklist', 'c2', ...args)).code, sent], [1, times], `wahss checklist ${args.join(' ')}: number of attempts when the response is cut off`);
      }
      sent = 0;
      eq([(await cli('edit', 'c2', '--body', 'U\n- [ ] n')).code, sent], [1, 1], 'wahss edit --body with items: sent once when the response is cut off');
      // If it had gone through, a retry would have said that nothing was saved.
      sent = 0;
      const cut = await cli('edit', 'c2', '--markdown', 'U', '--markdown-key', '000000000000');
      eq([cut.code, sent, /MAY have been saved/.test(cut.err)], [1, 1, true], 'wahss edit --markdown: sent once when the response is cut off');
    } finally { env.WAHSS_URL = url; stub.closeAllConnections(); stub.close(); }
  }

  {
    const p = mcpProcess = spawn('node', [resolve(HERE, '..', 'bin', 'main.ts'), 'mcp'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '', nr = 0;
    p.stdout!.on('data', d => { buf += d; });
    const rpc = async (method: string, params: unknown): Promise<any> => {
      const id = ++nr;
      p.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      const answer = () => buf.split('\n').slice(0, -1).map(l => JSON.parse(l)).find(m => m.id === id);
      await until(`MCP ${method}`, answer);
      return answer().result;
    };
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
    p.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const mcp = async (name: string, args: Record<string, unknown>): Promise<any> => (await rpc('tools/call', { name, arguments: { project: 'R', ...args } })).structuredContent;
    before = file();
    eq((await mcp('wahssboard_show_card', { id: 'c2' })).checklist, [{ key: A, text: 'a', done: false, depth: 0 }], 'MCP show_card: the checklist with a key');
    eq([(await mcp('wahssboard_edit_checklist', { id: 'c2', itemKey: A, itemDone: true })).outcome, changed(before, file())], ['written', ['- [x] a']], 'MCP: a tick');
    eq([(await mcp('wahssboard_edit_checklist', { id: 'c2', itemKey: A, itemDone: false })).outcome, changed(before, file())], ['written', []], 'MCP: itemDone false removes the tick');
    const no = await mcp('wahssboard_edit_checklist', { id: 'c2', itemKey: B, itemDone: true });
    eq([no.outcome, no.reason, changed(before, file())], ['not-written', 'conflict', []], 'MCP: an unknown key writes nothing');
    eq((await mcp('wahssboard_edit_checklist', { id: 'c2' })).outcome, 'not-written', 'MCP: without fields nothing is sent');
    const empty = await mcp('wahssboard_edit_card', { id: 'c3', body: '' });
    eq([empty.outcome, empty.reason, /section heading/.test(empty.error), file().includes('### Only text')], ['not-written', 'rejected', true, true], 'card to heading, MCP: refused with a message');
    const withoutKey = await mcp('wahssboard_edit_card', { id: 'c2', markdown: 'T' });
    eq([withoutKey.reason, /wahssboard_show_card/.test(withoutKey.error)], ['rejected', true], 'MCP edit_card: markdown without a key is refused, and the response says where to find it');
    const { markdownKey } = await mcp('wahssboard_show_card', { id: 'c2' });
    eq((await mcp('wahssboard_edit_card', { id: 'c2', markdown: 'T', markdownKey: '000000000000' })).reason, 'conflict', 'MCP edit_card: an old text key is a conflict');
    eq([(await mcp('wahssboard_edit_card', { id: 'c2', markdown: 'T\n\n- [ ] a\n\nMore again', markdownKey })).outcome, changed(before, file())], ['written', ['More again']], 'MCP edit_card: markdown changes one line');
    before = file();
  }

  // Pause: a queued tick is written when the commit is done.
  await call('POST', '/api/pause/R', { ttlSeconds: 1200, holder: 'checklisttest' });
  const queued = await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'c2', itemKey: A, itemDone: true }] }, { 'X-Wahss-Client': 'chat', 'X-Wahss-Defer': '1' });
  eq([queued.status, changed(before, file())], [202, []], 'pause: the tick is queued');
  await call('DELETE', '/api/pause/R');
  await until('the queued tick', () => changed(before, file()).length > 0);
  eq(changed(before, file()), ['- [x] a'], 'pause: it is written when the pause is released');

  // A queued text is not written if the text changed before the pause was released.
  await call('POST', '/api/pause/R', { ttlSeconds: 1200, holder: 'checklisttest' });
  const { markdownKey } = (await call('GET', '/api/board/R')).data.columns[0].cards.find((c: any) => c.id === 'c2');
  const queuedEdit = await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'c2', markdown: 'T\n\n- [ ] a\n\nQueued', markdownKey }] }, { 'X-Wahss-Client': 'chat', 'X-Wahss-Defer': '1' });
  writeFileSync(planPath, file().join('\n').replace('More again', 'Committed'), 'utf8');
  before = file();
  await call('DELETE', '/api/pause/R');
  let end: any;
  await until('the queued text', async () => { end = (await call('GET', '/api/queue/R')).data.entries.find((e: any) => e.queueId === queuedEdit.data.queueId); return ['failed', 'written'].includes(end?.status); });
  eq([queuedEdit.status, end?.status, changed(before, file()), file().includes('- [x] a')], [202, 'failed', [], true], 'pause: a queued text on a changed text writes nothing');
} finally {
  mcpProcess?.kill();
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nchecklist-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
