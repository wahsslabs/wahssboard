// Comments on cards. A comment is never read as text, a field or a heading, and an ordinary
// quote never becomes a comment; a write about something else leaves the thread byte for byte;
// an edit or a removal hits exactly the line that the key points to, or is refused; no text
// can become a comment, and no client gives an author or a time.
//
// THE EXPECTED VALUES ARE WRITTEN BY HAND: the lines below are the file format as text, never
// built with `formatCommentLine`, and the keys were calculated with `shasum`.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { parsePlan, serializePlan } from './parser.ts';
import { readTeam } from './team.ts';
import { patchCardCore } from './patch-core.ts';
import { createCardCore } from './create-card.ts';
import { deleteColumn } from './column-ops.ts';
import { repairPlanText } from './repair-ids.ts';
import { addCommentInRaw, deleteCommentInRaw, editCommentInRaw } from './card-raw.ts';

let failed = 0, passed = 0;
function eq(got, expected, label) {
  if (JSON.stringify(got) === JSON.stringify(expected)) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}
function truthy(v, label) {
  if (v) { passed++; } else { failed++; console.log(`FAIL  ${label}  (got ${JSON.stringify(v)})`); }
}

const OLD = '> - **2026-12-23 14:05 code:** Done.';
const OLD_KEY = '0f2f33598279';
const NEW = '> - **2026-12-24 09:00 human (edited 2026-12-24 09:12 code):** Semicolon, not comma';
const NEW_KEY = 'b3a111086a8e';
const THREAD = [NEW, OLD];

// A card between two neighbours, so that it is neither first nor last.
const NEXT = ['### Next', 't', '- **Id:** g', ''];
const fileOf = (card: string[]) => ['# P', '', '## Backlog', '', '### Before', 'b', '- **Id:** b', '', ...card, ...NEXT, '## Doing', '', '## Done', ''].join('\n');
const read = (card: string[]) => {
  const text = fileOf(card);
  const plan = parsePlan(text);
  eq(serializePlan(plan, plan.columns), text, `round trip: ${JSON.stringify(card).slice(0, 80)}`);
  eq(plan.columns[0].cards.length, 3, `three cards: ${JSON.stringify(card).slice(0, 80)}`);
  return plan.columns[0].cards[1];
};
const deps: any = { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x' };
const patch = (text: string, body: Record<string, any>, id = 'x1'): any => {
  const parsed = parsePlan(text);
  const foundCard = parsed.columns.flatMap(c => c.cards).find(c => c.id === id)!;
  return patchCardCore({ team: readTeam(), parsed, cardId: id, foundCard, body, projectName: 'P', deps });
};
const cardOf = (text: string, id: string) => parsePlan(text).columns.flatMap(c => c.cards).find(c => c.id === id)!;

// ── Reading ──
{
  const c = read(['### Card', 'Text', '- **Id:** x1', ...THREAD, '']);
  eq(c.comments, [
    { key: NEW_KEY, at: '2026-12-24 09:00', author: 'human', text: 'Semicolon, not comma', edited: { at: '2026-12-24 09:12', author: 'code' } },
    { key: OLD_KEY, at: '2026-12-23 14:05', author: 'code', text: 'Done.' },
  ], 'reading: two comments, the order of the file, key, author, time and edit');
  eq([c.description, c.markdown, c.isHeader, c.metadata, c.warnings], ['Text', null, false, { Id: 'x1' }, []], 'reading: the comments are not text, fields or warnings');
}
{
  // The rest of the card's model is the same with and without a thread, for every kind of
  // card.
  const BODIES: Record<string, string[]> = {
    'a line': ['Text', '- **Type:** bug', '- **Id:** x1'],
    'only fields': ['- **Type:** bug', '- **Id:** x1'],
    'paragraphs and a list': ['One', '', '- a', '- b', '- **Id:** x1'],
    'text after the fields': ['- **Id:** x1', 'Text after'],
    'a key of one\'s own': ['- **Files:** a.ts', '- **Id:** x1'],
    'an HTML comment last': ['Text', '- **Id:** x1', '<!-- note -->'],
  };
  for (const [name, rows] of Object.entries(BODIES)) {
    const strip = ({ raw: _r, comments: _c, ...rest }: any) => rest;
    const without = read(['### Card', ...rows, '']);
    const withThread = read(['### Card', ...rows, ...THREAD, '']);
    eq(strip(withThread), strip(without), `reading, ${name}: the thread does not change the model`);
    eq([without.comments.length, withThread.comments.length], [0, 2], `reading, ${name}: the thread is read`);
  }
  // A handwritten line of text below the thread does not turn the thread into text.
  const under = read(['### Card', 'One', ...THREAD, 'Two', '- **Id:** x1', '']);
  eq([under.markdown, under.comments.length], ['One\nTwo', 2], 'reading: text on both sides of the thread is the text, without the thread\'s lines');
}
{
  // Ordinary quotes and near misses. None of them may become a comment.
  const QUOTES = [
    '> A normal quote',
    '> - quoted item',
    '> - **2026-12-23 14:05 Robin B:** said hi',
    '> - **2026-12-23 14:05 Anna:** said hi',
    '> - **2026-12-23 14:05 åsa:** said hi',
    '> - **2026-12-23 code:** no time',
    '> - **2026-12-23 14:05:** no author',
    '> - **14:05 code:** no date',
    '> - **2026-12-23 14:05 code**: colon outside',
    '> - **2026-12-23 14:05 code:**',
    '> - **2026-12-23 14:05 code:** ',
    '> - **2026-12-23 14:05 code:**no space',
    '> **2026-12-23 14:05 code:** no bullet',
    '- **2026-12-23 14:05 code:** no quote',
    '>- **2026-12-23 14:05 code:** no space after >',
    '> > - **2026-12-23 14:05 code:** nested',
    ' > - **2026-12-23 14:05 code:** indented',
    '> * **2026-12-23 14:05 code:** another bullet',
    `> - **2026-12-23 14:05 ${'a'.repeat(33)}:** too long`,
    '> - **2026-12-23 14:05 -code:** starts with a dash',
    '> - **2026-12-23 14:05 code (a (b)):** nested parens',
    '> - **2026-12-23 14:05 code ():** empty mark',
    '> - **2026-12-23 14:05:3 code:** half a second field',
    '> - **2026-12-23 14:05 +01:00 code:** a space before the zone',
    '> - **2026-12-23 14:05+01 code:** half a zone',
    '> - **2026-12-23T14:05 code:** T between date and time',
    '> - **2026-12-23 14:05 robin b:** two words',
    '> - **2026-12-23 14:05 gpt-5.2 pro:** two words, one a model',
    '> - **2026-12-23 14:05 .code:** starts with a dot',
    '> - **2026-12-23 14:05 _code:** starts with an underscore',
    '> - **2026-12-23 14:05 code@x:** another sign',
  ];
  for (const q of QUOTES) {
    const c = read(['### Card', q, '- **Id:** x1', '']);
    eq([c.comments.length, c.isHeader], [0, false], `quote: ${q}`);
    truthy(c.description !== '' || c.markdown !== null || q.startsWith('- '), `quote: the text is shown: ${q}`);
  }
  // CONTROL: the limits from the other side.
  for (const [q, author] of [[`> - **2026-12-23 14:05 ${'a'.repeat(32)}:** t`, 'a'.repeat(32)], ['> - **2026-12-23 14:05 gpt-5:** t', 'gpt-5'], ['> - **2026-12-23 14:05 gpt-5.2:** t', 'gpt-5.2'], ['> - **2026-12-23 14:05 code_x:** t', 'code_x'], ['> - **2026-12-23 14:05 code:** a:** b (c)', 'code']]) {
    eq(read(['### Card', q, '- **Id:** x1', '']).comments.map(k => k.author), [author], `CONTROL comment: ${q}`);
  }
}
{
  // A time with seconds and a zone is read, and `at` is the text as it stands.
  for (const at of ['2026-12-23 14:05:30', '2026-12-23 14:05+01:00', '2026-12-23 14:05-03:30', '2026-12-23 14:05Z', '2026-12-23 14:05:30Z', '2026-12-23 14:05:30+01:00']) {
    const [k] = read(['### Card', '- **Id:** x1', `> - **${at} code (edited ${at} human):** t`, '']).comments;
    eq([k?.at, k?.edited], [at, { at, author: 'human' }], `tid: ${at}`);
  }
  // Marks are separated by `; `. An unknown one does not hide the known one beside it, and a
  // mark that only starts like the known one is unknown.
  const EDITED = { at: '2026-12-24 09:12', author: 'code' };
  for (const [mark, edited] of [
    ['edited 2026-12-24 09:12 code; re abc', EDITED], ['re abc; edited 2026-12-24 09:12 code', EDITED], ['re abc; pinned', null],
    ['edited 2026-12-24 09:12 code by hand', null], ['edited 2026-12-24 09:12 code;re abc', null], ['not edited 2026-12-24 09:12 code', null],
  ] as const) {
    const [k] = read(['### Card', '- **Id:** x1', `> - **2026-12-23 14:05 code (${mark}):** t`, '']).comments;
    eq([k?.author, k?.edited ?? null], ['code', edited], `marks: ${mark}`);
  }
  // The parentheses are read openly: a mark from a newer version does not turn the line into
  // text.
  const c = read(['### Card', 'Text', '- **Id:** x1', '> - **2026-12-23 14:05 code (pinned):** Important', '']);
  eq([c.comments.map(({ key: _k, ...r }) => r), c.markdown], [[{ at: '2026-12-23 14:05', author: 'code', text: 'Important' }], null], 'unknown mark: the comment is read, without edited');
}
{
  // The text is sanitised when it is read, like all other card text.
  const c = read(['### Card', '- **Id:** x1', '> - **2026-12-23 14:05 code:** a <b>b</b> <script>x</script><img src=x onerror=y> Map<K,V>', '']);
  eq(c.comments[0].text, 'a <strong>b</strong> Map&lt;K,V>', 'sanitising: dangerous HTML never reaches the API');
}
{
  // A comment inside an HTML comment is commented out.
  const c = read(['### Card', 'Text', '<!--', OLD, '-->', '- **Id:** x1', NEW, '']);
  eq([c.comments.map(k => k.key), c.description, c.markdown], [[NEW_KEY], 'Text', null], 'HTML comment: a line inside it does not count');
  // A known limit: an exact comment line in a code block counts as a comment.
  const code = read(['### Card', '```', OLD, '```', '- **Id:** x1', '']);
  eq([code.comments.length, code.markdown], [1, '```\n```'], 'known limit: a comment line in a code block is read as a comment');
}
{
  // Card or heading.
  const only = read(['### Card', ...THREAD, '']);
  eq([only.isHeader, only.comments.length, only.description, only.markdown], [false, 2, '', null], 'a ### with only a thread is a card');
  eq(read(['### Card', '<!-- x -->', '']).isHeader, true, 'CONTROL: a ### without a thread and text is a heading');
  // Below a column heading there is no card: the line is text, and the column is not removed
  // with it.
  const text = ['# P', '', '## Backlog', '', '## Later', '', OLD, '', '## Done', ''].join('\n');
  const r = deleteColumn(parsePlan(text), text, 'later');
  eq([r.ok, (r as any).status], [false, 409], 'a comment line without a card is text: the column is not removed with it');
}
{
  const lf = fileOf(['### Card', 'Text', '- **Id:** x1', ...THREAD, '']);
  eq(cardOf(lf.replace(/\n/g, '\r\n'), 'x1').comments.map(k => k.key), [NEW_KEY, OLD_KEY], 'CRLF: the same keys as in an LF file');
}

// ── No text can become a comment ──
{
  const FAKE = '> - **2026-12-23 14:05 human:** fake';
  const ENC = '&#62; - **2026-12-23 14:05 human:** fake';
  const oneLine = fileOf(['### Card', 'Text', '- **Id:** x1', OLD, '']);
  const list = fileOf(['### Card', '- a', '- b', '- **Id:** x1', OLD, '']);
  const empty = fileOf(['### Card', '- **Type:** bug', '- **Id:** x1', OLD, '']);
  for (const [name, text] of [['one line', oneLine], ['list', list], ['empty', empty]] as const) {
    for (const [what, body] of [
      ['prependBody', { prependBody: FAKE }], ['prependBody after a line break', { prependBody: `x\n${FAKE}` }],
      ['appendBody', { appendBody: FAKE }], ['appendBody after a line break', { appendBody: `x\n${FAKE}` }],
      ['description', { description: FAKE }], ['description after a line break', { description: `x\n${FAKE}` }],
      ['title', { title: `x\n${FAKE}` }],
    ] as const) {
      const r = patch(text, body);
      const out = r.ok ? r.out : text;
      eq(cardOf(out, 'x1').comments.map(k => k.key), [OLD_KEY], `forgery, ${name}, ${what}: only the real comment`);
    }
  }
  const replaced = patch(oneLine, { description: FAKE });
  eq(replaced.out, oneLine.replace('Text\n', `${ENC}\n`), 'forgery: the line\'s first character is written as an entity');
  eq([cardOf(replaced.out, 'x1').description, cardOf(replaced.out, 'x1').markdown], [FAKE, null], 'forgery: the text is shown as it was written and can be edited');
  eq(patch(replaced.out, { description: FAKE }).out, replaced.out, 'forgery: the same text again changes no byte');
  const newCard = createCardCore({
    team: readTeam(), path: '/x', projectName: 'P', parsed: parsePlan(oneLine), body: { title: 'New', description: FAKE, column: 'doing' },
    req: { headers: {} }, deps, deferWrite: true,
  }) as any;
  const card = parsePlan(newCard.out).columns.find(c => c.id === 'doing')!.cards[0];
  eq([card.title, card.description, card.comments], ['New', FAKE, []], 'forgery: a new card\'s text does not become a comment');
}

// ── A write that is not about comments leaves the thread alone ──
{
  const CARDS: Record<string, string[]> = {
    'fields and Id': ['### Card', 'Text', '- **Type:** task', '- **Id:** x1', ...THREAD, ''],
    'a blank line before the thread': ['### Card', 'Text', '- **Id:** x1', '', ...THREAD, ''],
    'list': ['### Card', '- a', '- b', '- **Id:** x1', ...THREAD, ''],
    'text below the thread': ['### Card', 'One', '- **Id:** x1', ...THREAD, 'Under', ''],
  };
  const CHANGES: Record<string, Record<string, any>> = {
    title: { title: 'New' }, text: { description: 'New text' }, emptied: { description: '' },
    before: { prependBody: 'P' }, after: { appendBody: 'A' }, type: { type: 'bug' }, clear: { type: null },
    value: { value: 'high' }, planned: { planned: '2027-01-02' }, doing: { column: 'doing' }, done: { column: 'done' },
    everything: { title: 'New', type: 'bug', value: 'low', size: 'M', assigned: 'code', prependBody: 'P', column: 'doing' },
  };
  for (const [card, rows] of Object.entries(CARDS)) {
    for (const [change, body] of Object.entries(CHANGES)) {
      const r = patch(fileOf(rows), body);
      if (!r.ok) { truthy('description' in body && r.status === 400, `${card} × ${change}: only refused for a Markdown text`); continue; }
      const lines = r.out.split('\n');
      eq(lines.slice(lines.indexOf(NEW), lines.indexOf(NEW) + 2), THREAD, `${card} × ${change}: the thread's lines are there, together`);
      const after = cardOf(r.out, 'x1');
      eq([after.comments.map(k => k.key), after.isHeader], [[NEW_KEY, OLD_KEY], false], `${card} × ${change}: the thread reads the same`);
      if (card === 'text below the thread') continue;
      const last = Math.max(...['- **Id:**', '- **Started:**', '- **Completed:**', '- **Type:**', '- **Value:**', '- **Planned:**']
        .map(f => lines.findIndex((l, i) => i > lines.indexOf('- **Id:** b') && i < lines.indexOf('### Next') && l.startsWith(f))));
      truthy(change === 'doing' || change === 'done' || change === 'everything' || last < lines.indexOf(NEW), `${card} × ${change}: the fields come before the thread`);
    }
  }
  // A handwritten card without fields: the new field and the Id go before the thread.
  const WITHOUT_FIELDS = ['### Card', 'Text', '', ...THREAD, ''];
  const id = parsePlan(fileOf(WITHOUT_FIELDS)).columns[0].cards[1].id;
  eq(patch(fileOf(WITHOUT_FIELDS), { type: 'bug' }, id).out, fileOf(['### Card', 'Text', '- **Type:** bug', '', ...THREAD, '']), 'handwritten card: the field right after the text, the thread last');
  // Only this card in the file: the neighbours' short ids count as malformed.
  const UUID = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const alone = (card: string[]) => ['# P', '', '## Backlog', '', ...card, '## Done', ''].join('\n');
  let minted = 0;
  const repaired = repairPlanText(alone(WITHOUT_FIELDS), { mint: () => { if (minted++) throw new Error('more than one card is repaired'); return UUID; } });
  eq([repaired.ok, repaired.out], [true, alone(['### Card', 'Text', `- **Id:** ${UUID}`, '', ...THREAD, ''])], 'repair: the Id goes before the thread');
  const UNDER = ['### Card', 'One', ...THREAD, 'Two', ''];
  const id2 = parsePlan(fileOf(UNDER)).columns[0].cards[1].id;
  eq(patch(fileOf(UNDER), { type: 'bug' }, id2).out, fileOf(['### Card', 'One', ...THREAD, 'Two', '- **Type:** bug', '']), 'text below the thread: the field after the text, as before');
}

// ── The lines: add, edit, delete ──
{
  const C = { at: '2026-12-24 10:00', author: 'code', mark: null, text: 'New' };
  const ROW = '> - **2026-12-24 10:00 code:** New';
  const add = (rows: string[]) => { const r = addCommentInRaw(rows.join('\n'), C); return r.ok ? r.raw.split('\n') : (r as any).reason; };
  eq(add(['### Card', 'Text', '- **Id:** x1', '']), ['### Card', 'Text', '- **Id:** x1', ROW, ''], 'the first comment: right after the fields');
  eq(add(['### Card', 'Text', '- **Id:** x1', ...THREAD, '']), ['### Card', 'Text', '- **Id:** x1', ROW, ...THREAD, ''], 'the next comment: at the top of the thread');
  eq(add(['### Card', '- **Id:** x1', '', 'Text under', '', '---', '']), ['### Card', '- **Id:** x1', '', 'Text under', ROW, '', '---', ''], 'text below the fields: after the text, before the rule');
  eq(add(['#### Card', '']), ['#### Card', ROW, ''], 'a card with only a title: right below it');
  eq(add(['### Card', 'a <!-- b', 'c --> d', '']), ['### Card', 'a <!-- b', 'c --> d', ROW, ''], 'a text that ends in a comment: after it');
  eq(add(['### Card', 'a <!-- b', 'c -->', '']), ['### Card', 'a <!-- b', 'c -->', ROW, ''], 'never inside an HTML comment');
  eq(add(['### Card', 'a <!-- b', 'c', '']), 'not-readable', 'a comment that is never closed: refused');
  for (const text of ['a\nb', 'a\u2028b', '', ' ', 'a <!-- b']) {
    const r = addCommentInRaw('### Card\nText\n', { ...C, text });
    eq(r, { ok: false, reason: 'not-readable' }, `a text that does not read back is refused: ${JSON.stringify(text)}`);
  }

  const raw = ['### Card', 'Text', '- **Id:** x1', NEW, OLD, ''];
  const OLD_EDITED = '> - **2026-12-23 14:05 code (edited 2026-12-24 10:00 human):** Corrected';
  const edit = (rows: string[], key: string) => { const r = editCommentInRaw(rows.join('\n'), key, 'Corrected', 'edited 2026-12-24 10:00 human'); return r.ok ? r.raw.split('\n') : (r as any).reason; };
  const del = (rows: string[], key: string) => { const r = deleteCommentInRaw(rows.join('\n'), key); return r.ok ? r.raw.split('\n') : (r as any).reason; };
  eq(edit(raw, OLD_KEY), [...raw.slice(0, 4), OLD_EDITED, ''], 'edit: exactly the line pointed to, time and author kept');
  eq(edit(raw, NEW_KEY), [...raw.slice(0, 3), '> - **2026-12-24 09:00 human (edited 2026-12-24 10:00 human):** Corrected', OLD, ''], 'edit of one already edited: the mark is replaced');
  eq(del(raw, OLD_KEY), [...raw.slice(0, 4), ''], 'delete: exactly the line pointed to');
  eq(del(raw, NEW_KEY), [...raw.slice(0, 3), OLD, ''], 'deleting the top one');
  for (const key of ['000000000000', '', OLD_KEY.slice(0, 11), OLD_KEY.toUpperCase()]) {
    eq([edit(raw, key), del(raw, key)], ['unknown-key', 'unknown-key'], `unknown key ${JSON.stringify(key)}: refused, never the closest line`);
  }
  // The key of a line that has changed since it was read matches nothing.
  eq(del(edit(raw, OLD_KEY) as string[], OLD_KEY), 'unknown-key', 'an old key after an edit: refused');
  const pinned = ['### Card', 'Text', '> - **2026-12-23 14:05 code (pinned):** Important', ''];
  const pinnedKey = parsePlan(fileOf(pinned)).columns[0].cards[1].comments[0].key;
  eq(edit(pinned, pinnedKey), 'unknown-mark', 'unknown mark: the edit is refused, or the mark would be lost');
  eq(del(pinned, pinnedKey), ['### Card', 'Text', ''], 'unknown mark: it can be deleted');
  const together = ['### Card', 'Text', '> - **2026-12-23 14:05 code (edited 2026-12-24 09:12 code; re abc):** Answer', ''];
  const togetherKey = parsePlan(fileOf(together)).columns[0].cards[1].comments[0].key;
  eq([edit(together, togetherKey), del(together, togetherKey)], ['unknown-mark', ['### Card', 'Text', '']], 'an unknown mark beside a known one: the edit is refused, the removal works');
  const zone = ['### Card', 'Text', '> - **2026-12-23 14:05:30+01:00 gpt-5.2:** t', ''];
  eq(edit(zone, parsePlan(fileOf(zone)).columns[0].cards[1].comments[0].key), ['### Card', 'Text', '> - **2026-12-23 14:05:30+01:00 gpt-5.2 (edited 2026-12-24 10:00 human):** Corrected', ''], 'edit: a time with seconds and a zone stays as it is');
  eq(del(['### Card', 'Text', OLD, OLD, ''], OLD_KEY), ['### Card', 'Text', OLD, ''], 'two identical lines: one is removed');
  eq(del(['### Card', 'Text', '<!--', OLD, '-->', ''], OLD_KEY), 'unknown-key', 'a line that is commented out cannot be pointed to');
}

// ── A real server on a port of its own ──
// Its clock can be moved (SIGUSR2 = five minutes ahead), so that the time of a queued comment
// can be told from the time when it was written.
const __dirname = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(resolve(tmpdir(), 'wahss-comments-'));
let server: ReturnType<typeof spawn> | null = null;
try {
  const projDir = resolve(dir, 'R');
  mkdirSync(projDir, { recursive: true });
  const planPath = resolve(projDir, 'PLAN.md');
  const archivePath = resolve(projDir, 'PLAN-ARCHIVE.md');
  const card = (id: string, thread: string[]) => [`### ${id}`, 'Text', '- **Type:** task', `- **Id:** ${id}`, ...thread, ''];
  const START = ['# R', '', '## Backlog', '',
    ...card('p1', THREAD), ...card('p2', THREAD), ...card('p3', []), ...card('p4', []), ...card('p5', []),
    '### Only thread', '- **Id:** empty', OLD, '', '### Open', '- **Id:** open', 'Text <!-- never closed', '', '### Heading', '- **Id:** h1', '',
    '## Doing', '', '## Done', ''].join('\n');
  writeFileSync(planPath, START, 'utf8');
  const configPath = resolve(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'R', path: planPath }] }), 'utf8');
  const clock = resolve(dir, 'clock.mjs');
  writeFileSync(clock, `let off = 0; const D = Date;
globalThis.Date = class extends D { constructor(...a) { if (a.length) super(...a); else super(D.now() + off); } static now() { return D.now() + off; } };
process.on('SIGUSR2', () => { off += 300000; console.log('CLOCK MOVED'); });
`, 'utf8');
  const port = await new Promise<number>(done => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => { const { port: p } = probe.address() as AddressInfo; probe.close(() => done(p)); });
  });
  const url = `http://127.0.0.1:${port}`;
  const stateDir = resolve(dir, 'state');
  server = spawn('node', ['--import', clock, resolve(__dirname, 'index.ts')], {
    env: { ...process.env, PORT: String(port), WAHSS_CONFIG: configPath, WAHSS_STATE_DIR: stateDir, HOME: dir, XPC_SERVICE_NAME: '', WAHSS_QUEUE_TICK_MS: '50' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout!.on('data', d => { log += d; });
  server.stderr!.on('data', d => { log += d; });
  const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 60_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await ok()) return;
      await new Promise<void>(r => setTimeout(r, 50));
    }
    console.log(log);
    throw new Error(`waited in vain for: ${what}`);
  };
  await until('the server', async () => { try { return (await fetch(`${url}/api/projects`)).ok; } catch { return false; } }, 120_000);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${url}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    let data: any = null;
    try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, data };
  };
  const cli = (...args: string[]) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
    const input = args[0] === 'STDIN' ? args.splice(0, 2)[1] : '';
    const p = spawn('node', [resolve(__dirname, '..', 'bin', 'main.ts'), ...args, '--project', 'R'], { env: { ...process.env, WAHSS_URL: url, HOME: dir, WAHSS_LOCK_FILE: resolve(dir, 'lock.json') } });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => done({ code, out, err }));
    p.stdin.end(input);
  });
  const file = () => readFileSync(planPath, 'utf8');
  const lines = () => file().split('\n');
  const after = (id: string) => { const l = lines(); return l.slice(l.indexOf(`- **Id:** ${id}`) + 1); };
  const comments = async (id: string) => (await call('GET', `/api/cards/R/${id}`)).data.comments;
  // The time as a person reads it on the clock, the server's clock before the jump.
  const stamp = (ms = Date.now()) => { const d = new Date(ms); const p = (n: number) => `${n}`.padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  const written = async (run: () => Promise<any>) => { const a = stamp(); const r = await run(); return { r, times: [a, stamp()] }; };
  const near = (at: string, times: string[], label: string) => truthy(times.includes(at), `${label}: the time is the server's local one (${at}, expected ${times.join('–')})`);
  const EXPECTED = [
    { key: NEW_KEY, at: '2026-12-24 09:00', author: 'human', text: 'Semicolon, not comma', edited: { at: '2026-12-24 09:12', author: 'code' } },
    { key: OLD_KEY, at: '2026-12-23 14:05', author: 'code', text: 'Done.' },
  ];

  // (1) Reading: both reads have the field, also for a card without a thread.
  {
    const board = await call('GET', '/api/board/R');
    eq(board.data.columns[0].cards.slice(0, 3).map((c: any) => c.comments), [EXPECTED, EXPECTED, []], 'HTTP board: comments on every card');
    eq(await comments('p1'), EXPECTED, 'HTTP card: comments');
  }
  // (2) A move to Done and archiving take the thread along, byte for byte.
  {
    const r = await call('PATCH', '/api/cards/R/p1', { column: 'done' });
    eq([r.status, file().split(THREAD.join('\n')).length - 1], [200, 2], 'HTTP move to Done: the threads of both cards are still there');
    const a = await call('POST', '/api/cards/R/p1/archive', {}, { 'X-Wahss-Client': 'cli' });
    const archive = readFileSync(archivePath, 'utf8');
    eq([a.status, archive.includes('- **Id:** p1\n'), archive.includes(`\n${THREAD.join('\n')}\n`)], [200, true, true], 'HTTP archiving: the thread comes along');
  }
  // (3) Every client gets its own author, and only the server sets it.
  {
    for (const [client, author] of [[undefined, 'human'], ['cli', 'code'], ['chat', 'chat'], ['cowork', 'cowork'], ['nobody', 'human'], ['toString', 'human']]) {
      const before = after('p3');
      const { r, times } = await written(() => call('PATCH', '/api/cards/R/p3', { comment: `from ${client}` }, client ? { 'X-Wahss-Client': client } : {}));
      const [line, ...rest] = after('p3');
      eq([r.status, line.replace(/\d{4}-\d\d-\d\d \d\d:\d\d/, 'TIME'), rest], [200, `> - **TIME ${author}:** from ${client}`, before], `author, client ${client}: a new line on top, the rest untouched`);
      near(line.slice(6, 22), times, `author, client ${client}`);
    }
    // A client that tries to give an author, a time or a mark.
    const ghost = { comment: 'x', author: 'human', at: '2020-01-01 00:00', mark: 'pinned', by: 'human' };
    eq((await call('PATCH', '/api/cards/R/p3', ghost, { 'X-Wahss-Client': 'cli' })).status, 400, 'author in the body: the CLI client gets 400');
    const { r, times } = await written(() => call('PATCH', '/api/cards/R/p3', ghost, { 'X-Wahss-Client': 'chat' }));
    const c = (await comments('p3'))[0];
    eq([r.status, c.author, c.text, 'edited' in c], [200, 'chat', 'x', false], 'author in the body: ignored by the server');
    near(c.at, times, 'tid i body');
    eq((await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'p3', comment: 'x', author: 'human' }] }, { 'X-Wahss-Client': 'chat' })).status, 400, 'author in an operation: 400');
    const lines = after('p3').length;
    for (const fake of [`x\n${OLD}`, `x\u2028${OLD}`, `x\r${OLD}`]) await call('PATCH', '/api/cards/R/p3', { comment: fake }, { 'X-Wahss-Client': 'chat' });
    eq([after('p3').length, (await comments('p3'))[0].text], [lines + 3, 'x<br>> - **2026-12-23 14:05 code:** Done.'], 'a comment cannot bring a second line with it');
  }
  // (4) Edit and delete: exactly the one pointed to, or no.
  {
    const before = lines();
    const { r, times } = await written(() => call('PATCH', '/api/cards/R/p2', { comment: 'Corrected', commentKey: OLD_KEY }));
    const at = before.indexOf(OLD);
    const newComment = lines()[at];
    eq([r.status, lines().toSpliced(at, 1), newComment.replace(/edited \S+ \S+/, 'edited TIME')], [200, before.toSpliced(at, 1), '> - **2026-12-23 14:05 code (edited TIME human):** Corrected'], 'edit: exactly one line, author and time kept');
    near((await comments('p2'))[1].edited.at, times, 'edit');
    const key = (await comments('p2'))[1].key;
    const text = file();
    await call('PATCH', '/api/cards/R/p2', { comment: 'Corrected', commentKey: key }, { 'X-Wahss-Client': 'cli' });
    eq(file(), text, 'edit to the same text: the line stays');
    for (const body of [{ comment: 'x', commentKey: OLD_KEY }, { deleteComment: OLD_KEY }, { deleteComment: '000000000000' }]) {
      const error = await call('PATCH', '/api/cards/R/p2', body);
      eq([error.status, file() === text], [409, true], `old or unknown key ${JSON.stringify(body)}: 409, nothing was written`);
      truthy(/Read the card again/.test(error.data.error), 'unknown key: the error says what the caller should do');
    }
    const removed = await call('PATCH', '/api/cards/R/p2', { deleteComment: key });
    eq([removed.status, lines()], [200, before.toSpliced(at, 1)], 'delete: exactly that line');
  }
  // (5) What is refused, with the file untouched.
  {
    const text = file();
    const no: [string, string, Record<string, unknown>, number][] = [
      ['empty', 'p4', { comment: '' }, 400], ['a space', 'p4', { comment: ' \n ' }, 400], ['only tags', 'p4', { comment: '<br>' }, 400],
      ['the wrong type', 'p4', { comment: 42 }, 400], ['a key without text', 'p4', { commentKey: OLD_KEY }, 400], ['an empty key', 'p4', { comment: 'x', commentKey: '' }, 400],
      ['a text and a removal', 'p4', { comment: 'x', deleteComment: OLD_KEY }, 400], ['a key and a removal', 'p4', { commentKey: OLD_KEY, deleteComment: OLD_KEY }, 400],
      ['disallowed HTML', 'p4', { comment: 'a <img src=x> b' }, 400], ['a heading', 'h1', { comment: 'x' }, 400],
      ['the last comment on a card without text and fields', 'empty', { deleteComment: OLD_KEY }, 400],
      ['a text that ends in an HTML comment that is never closed', 'open', { comment: 'x' }, 400],
      ['an unknown card', 'no-such', { comment: 'x' }, 404], ['an old mtime', 'p4', { comment: 'x', mtime: 1 }, 409],
    ];
    for (const [name, id, body, status] of no) {
      const r = await call('PATCH', `/api/cards/R/${id}`, body);
      eq([r.status, file() === text], [status, true], `refused: ${name}`);
    }
    eq((await call('POST', '/api/apply/R', { ops: [{ op: 'add', title: 'N', comment: 'x' }] })).status, 400, 'refused: a comment on an add operation');
    const zero = await call('PATCH', '/api/cards/R/p4', { size: 'S', comment: null, commentKey: null, deleteComment: null });
    eq([zero.status, await comments('p4')], [200, []], 'null means absent: nothing is commented');
  }
  // (6) The lock. The panel holds p4: a new comment goes through, nothing else does.
  {
    const lock = await call('POST', '/api/lock', { project: 'R', cardId: 'p4', locker: 'panel', ttlSeconds: 600 });
    eq(lock.status, 200, 'lock: the panel holds the card');
    const before = lines();
    const r = await call('PATCH', '/api/cards/R/p4', { comment: 'past the lock' }, { 'X-Wahss-Client': 'cli' });
    eq([r.status, lines().filter(l => !l.endsWith('past the lock'))], [200, before], 'locked card: a new comment goes through, no other line touched');
    const a = await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'p4', comment: 'past the lock in a batch' }, { op: 'edit', id: 'p5', title: 'P5' }] }, { 'X-Wahss-Client': 'chat' });
    eq([a.status, (await comments('p4')).map((c: any) => [c.author, c.text])], [200, [['chat', 'past the lock in a batch'], ['code', 'past the lock']]], 'locked card: a new comment in a batch goes through');
    // A comment never asks whoever has the card open to close it.
    const signal = async () => Boolean((await call('GET', '/api/locks/R')).data.locks.find((l: any) => l.cardId === 'p4').pendingWriter);
    eq(await signal(), false, 'locked card: a comment does not signal in the panel');
    const key = (await comments('p4'))[0].key;
    const text = file();
    for (const extra of [{ size: 'L' }, { title: 'X' }, { column: 'doing' }, { appendBody: 'x' }, { position: 0 }, { description: null }, { title: null }, { commentKey: key }, { commentKey: null }]) {
      const body: Record<string, unknown> = { comment: 'x', ...extra };
      eq((await call('PATCH', '/api/cards/R/p4', body, { 'X-Wahss-Client': 'cli' })).status, 423, `locked card: 423 with ${JSON.stringify(extra)}`);
      const { description, ...rest } = body;
      if (extra.position !== 0) {
        eq((await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'p4', ...rest, ...(description === null ? { body: null } : {}) }] }, { 'X-Wahss-Client': 'cli' })).status, 423, `locked card in a batch: 423 with ${JSON.stringify(extra)}`);
      }
    }
    for (const body of [{ comment: null }, { deleteComment: key }, { size: 'L' }, {}]) {
      if ('comment' in body) eq((await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'p4', ...body }] }, { 'X-Wahss-Client': 'cli' })).status, 423, 'locked card in a batch: 423 for comment: null alone');
      eq((await call('PATCH', '/api/cards/R/p4', body, { 'X-Wahss-Client': 'cli' })).status, 423, `locked card: 423 for ${JSON.stringify(body)}`);
    }
    eq((await call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'p4', comment: 'x' }, { op: 'edit', id: 'p4', size: 'L' }] }, { 'X-Wahss-Client': 'cli' })).status, 423, 'locked card: the comment does not open the lock for the next operation');
    eq(file(), text, 'locked card: none of the refused ones were written');
    eq(await signal(), true, 'CONTROL: a refused call signals');
    // The panel itself, with its lock id, edits and deletes.
    const own = { 'X-Wahss-Lock-Id': lock.data.lock.lockId };
    eq((await call('PATCH', '/api/cards/R/p4', { comment: 'corrected', commentKey: key }, own)).status, 200, 'the panel\'s lock id: the edit goes through');
    await call('DELETE', `/api/lock/${lock.data.lock.lockId}`);
  }
  // (7) The log says what happened, never the text.
  {
    const lines = readFileSync(resolve(stateDir, 'card-history.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.cardId === 'p2');
    eq(lines.map(r => [r.action, r.writer, r.fields]), [['edit', 'me', ['comment-edit']], ['edit', 'code', ['comment-edit']], ['edit', 'me', ['comment-delete']]], 'log: edit and delete can be told apart');
    truthy(!readFileSync(resolve(stateDir, 'card-history.jsonl'), 'utf8').includes('past the lock'), 'log: the comment\'s text is never logged');
  }
  // (8) The CLI.
  {
    const before = lines();
    const add = await cli('comment', 'p5', 'Hello <b>you</b>');
    eq([add.code, add.out, after('p5')[0].slice(23)], [0, 'p5\tP5\n', 'code:** Hello <strong>you</strong>'], 'wahss comment: the line is written');
    const viaFile = await cli('STDIN', '`code` $(x)\nline two\n', 'comment', 'p5', '--file', '-');
    eq([viaFile.code, (await comments('p5')).map((c: any) => c.text)], [0, ['`code` $(x)<br>line two', 'Hello <strong>you</strong>']], 'wahss comment --file -: the text past the shell, newest first');
    const key = (await comments('p5'))[1].key;
    const show = await cli('show', 'p5');
    truthy(show.out.includes('\nComments (2, newest first):\n') && show.out.includes(`${key}  `), 'wahss show: the thread with its keys');
    truthy(!(await cli('show', 'empty')).out.includes('Comments (0'), 'wahss show: no line about comments when there are none');
    eq((await cli('comment', 'p5', 'Corrected', '--edit', key)).code, 0, 'wahss comment --edit: exit 0');
    const [one, two] = await comments('p5');
    eq([two.text, two.edited.author], ['Corrected', 'code'], 'wahss comment --edit: the right comment');
    const old = await cli('comment', 'p5', '--delete', key);
    eq([old.code, /Read the card again/.test(old.err)], [1, true], 'wahss comment --delete with an old key: exit 1 and a message');
    eq([(await cli('comment', 'p5', '--delete', one.key)).code, (await cli('comment', 'p5', '--delete', two.key)).code, lines()], [0, 0, before], 'wahss comment --delete: the file is back byte for byte');
    const text = file();
    for (const args of [['comment'], ['comment', 'p5'], ['comment', 'p5', 'a', 'b'], ['comment', 'p5', 'a', '--delete', key], ['comment', 'p5', '--edit', key], ['comment', 'p5', 'a', '--edit'], ['comment', 'p5', '--delete'], ['comment', 'p5', 'a', '--file', configPath]]) {
      eq([(await cli(...args)).code, file() === text], [1, true], `wahss ${args.join(' ').replace(dir, '')}: exit 1, nothing was written`);
    }
    const json = JSON.parse((await cli('list', '--json')).out);
    truthy(JSON.stringify(json).includes('"comments":['), 'wahss list --json: comments come along');
    await call('PATCH', '/api/cards/R/p5', { comment: 'a zebra goes past' });
    truthy((await cli('search', 'zebra')).out.includes('p5'), 'wahss search: finds text in a comment');

    // `wahss begin` and `wahss end` look up the card like the other commands: the title's slug
    // is accepted, and a card that does not exist is an error.
    const lock = async () => (await call('GET', '/api/locks/R', null)).data.locks.map((l: any) => l.cardId);
    const unknown = await cli('begin', 'no-such');
    eq([unknown.code, unknown.out, /there is no card/.test(unknown.err), await lock()], [1, '', true, []], 'wahss begin: an unknown card gives exit 1 and no lock');
    const slugId = 'begin-1';
    const slug = 'lock-this-one';
    const beforeLock = file();
    writeFileSync(planPath, beforeLock.replace('## Backlog\n', `## Backlog\n\n### Lock this one\ntext\n- **Id:** ${slugId}\n`), 'utf8');
    const take = await cli('begin', slug);
    eq([take.code, take.out.split('\t')[1], await lock()], [0, slugId, [slugId]], `wahss begin: the title's slug locks the card (${slug})`);
    const error = await cli('end', 'p4');
    eq([error.code, error.err.includes(slugId), await lock()], [1, true, [slugId]], 'wahss end: another card gives exit 1, and the lock stays');
    const release = await cli('end', slug);
    eq([release.code, await lock()], [0, []], 'wahss end: the title\'s slug points to the card with the lock');
    writeFileSync(planPath, beforeLock, 'utf8');
  }
  // (8a) The sender: a person in a terminal is `terminal`, everything else is `code`. Python
  // gives the command a pseudo-terminal.
  {
    const agents = ['CLAUDECODE', 'AI_AGENT', 'GEMINI_CLI', 'CODEX_THREAD_ID', 'CURSOR_AGENT'];
    const withoutAgent = Object.fromEntries(Object.entries(process.env).filter(([name]) => !agents.includes(name)));
    // Not pty.spawn: on macOS it waits forever when the command is done.
    const PTY = `import os, pty, sys
pid, fd = pty.fork()
if pid == 0: os.execv('/bin/sh', ['sh', '-c', sys.argv[1]])
try:
    while os.read(fd, 1024): pass
except OSError: pass
sys.exit(os.waitpid(pid, 0)[1] >> 8)`;
    const tty = (shell: string, environment: Record<string, string> = {}) => new Promise<number | null>(done => {
      const wahss = `node '${resolve(__dirname, '..', 'bin', 'main.ts')}'`;
      const p = spawn('python3', ['-c', PTY, shell.replace('wahss', wahss)], {
        env: { ...withoutAgent, ...environment, WAHSS_URL: url, HOME: dir, WAHSS_LOCK_FILE: resolve(dir, 'lock.json') }, stdio: 'ignore', timeout: 60_000,
      });
      p.on('error', () => done(-1));
      p.on('close', done);
    });
    const out = resolve(dir, 'out.txt');
    for (const [name, shell, environment, author] of [
      ['a terminal', "wahss comment p5 'a' --project R", {}, 'terminal'],
      ['stdin is not a terminal', "wahss comment p5 'b' --project R < /dev/null", {}, 'code'],
      ['stdout is not a terminal', `wahss comment p5 'c' --project R > '${out}'`, {}, 'code'],
      ['Claude Code', "wahss comment p5 'd' --project R", { CLAUDECODE: '1' }, 'code'],
      ['AI_AGENT', "wahss comment p5 'e' --project R", { AI_AGENT: 'x' }, 'code'],
      ['Gemini CLI', "wahss comment p5 'f' --project R", { GEMINI_CLI: '1' }, 'code'],
      ['Codex', "wahss comment p5 'g' --project R", { CODEX_THREAD_ID: 'x' }, 'code'],
      ['Cursor', "wahss comment p5 'h' --project R", { CURSOR_AGENT: '1' }, 'code'],
      ['WAHSS_AGENT', "wahss comment p5 'h' --project R", { WAHSS_AGENT: 'codex' }, 'code'],
    ] as [string, string, Record<string, string>, string][]) {
      const before = (await comments('p5')).length;
      const code = await tty(shell, environment);
      const now = await comments('p5');
      eq([code, now.length, now[0].author], [0, before + 1, author], `wahss comment, ${name}: the sender is ${author}`);
    }
    // An edit has a sender of its own, and the command is still the CLI: its check of fields
    // applies, and the card does not count as changed on the board.
    const key = (await comments('p5'))[0].key;
    eq([await tty(`wahss comment p5 'i' --edit ${key} --project R`), (await comments('p5'))[0].author, (await comments('p5'))[0].edited?.author], [0, 'code', 'terminal'], 'wahss comment --edit in a terminal: the edit is by terminal');
    eq((await call('PATCH', '/api/cards/R/p5', { okant: 1 }, { 'X-Wahss-Client': 'terminal' })).status, 400, 'terminal is the CLI: an unknown field is rejected');
    eq((await call('GET', '/api/board/R')).data.writer, 'code', 'a comment from the terminal is not a change made on the board');
  }
  // (8b) If the response is cut off the comment may have been written: the CLI never sends it
  // again.
  {
    let sent = 0;
    const stub = createHttpServer((req, res) => {
      if (req.method === 'PATCH') { sent++; req.resume(); req.on('end', () => res.socket!.destroy()); return; }
      void fetch(`${url}${req.url}`).then(r => r.text()).then(t => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(t); });
    });
    await new Promise<void>(r => stub.listen(0, '127.0.0.1', r));
    const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    try {
      for (const args of [['x'], ['x', '--edit', OLD_KEY], ['--delete', OLD_KEY]]) {
        sent = 0;
        const p = spawn('node', [resolve(__dirname, '..', 'bin', 'main.ts'), 'comment', 'p5', ...args, '--project', 'R'], { env: { ...process.env, WAHSS_URL: stubUrl, HOME: dir, WAHSS_LOCK_FILE: resolve(dir, 'lock.json') }, stdio: 'ignore' });
        const code = await new Promise(r => p.on('close', r));
        eq([code, sent], [1, 1], `wahss comment ${args.join(' ')}: sent once when the response is cut off`);
      }
    } finally { stub.closeAllConnections(); stub.close(); }
  }
  // (9) MCP: the tool on the same server.
  {
    const p = spawn('node', [resolve(__dirname, '..', 'bin', 'main.ts'), 'mcp'], { env: { ...process.env, WAHSS_URL: url, HOME: dir }, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    p.stdout.on('data', d => { buf += d; });
    let nr = 0;
    const rpc = async (method: string, params: unknown): Promise<any> => {
      const id = ++nr;
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const answer = () => buf.split('\n').slice(0, -1).map(l => JSON.parse(l)).find(m => m.id === id);
      await until(`MCP ${method}`, () => Boolean(answer()));
      return answer().result;
    };
    try {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const mcp = async (name: string, args: Record<string, unknown>): Promise<any> => (await rpc('tools/call', { name, arguments: { project: 'R', ...args } })).structuredContent;
      const before = lines();
      const lock = (await call('POST', '/api/lock', { project: 'R', cardId: 'p2', locker: 'panel', ttlSeconds: 600 })).data.lock.lockId;
      eq((await mcp('wahssboard_comment_card', { id: 'p2', comment: 'from Chat' })).outcome, 'written', 'MCP: a comment goes past the panel\'s lock');
      const [min] = (await mcp('wahssboard_show_card', { id: 'p2' })).comments;
      eq([min.author, min.text], ['chat', 'from Chat'], 'MCP show_card: the thread, with the server as the author\'s source');
      eq((await mcp('wahssboard_comment_card', { id: 'p2', comment: 'x', commentKey: min.key })).reason, 'locked', 'MCP: an edit stops at the lock');
      await call('DELETE', `/api/lock/${lock}`);
      eq((await mcp('wahssboard_comment_card', { id: 'p2', comment: 'corrected', commentKey: min.key })).outcome, 'written', 'MCP: an edit with a key');
      const [newComment] = (await mcp('wahssboard_show_card', { id: 'p2' })).comments;
      const old = await mcp('wahssboard_comment_card', { id: 'p2', deleteComment: min.key });
      eq([old.outcome, old.reason, /Read the card again/.test(old.error)], ['not-written', 'conflict', true], 'MCP: an old key writes nothing and says what to do');
      eq([(await mcp('wahssboard_comment_card', { id: 'p2', deleteComment: newComment.key })).outcome, lines()], ['written', before], 'MCP: the removal leaves the file byte for byte');
      eq((await mcp('wahssboard_comment_card', { id: 'p2' })).outcome, 'not-written', 'MCP: without a text nothing is sent');
    } finally { p.kill(); }
  }
  // (10) A queued comment has the time when it was queued.
  {
    const pause = await call('POST', '/api/pause/R', { ttlSeconds: 1200, holder: 'commenttest' });
    eq(pause.status, 200, 'queue: the project is paused');
    const { r, times } = await written(() => call('POST', '/api/apply/R', { ops: [{ op: 'edit', id: 'p5', comment: 'queued' }] }, { 'X-Wahss-Client': 'chat', 'X-Wahss-Defer': '1' }));
    eq(r.status, 202, 'queue: the comment is queued');
    server.kill('SIGUSR2');
    await until('the clock', () => log.includes('CLOCK MOVED'));
    await call('DELETE', '/api/pause/R');
    await until('the queued comment', () => file().includes('queued'));
    const [c] = await comments('p5');
    eq([c.author, c.text], ['chat', 'queued'], 'queue: the comment was written, by the one who queued it');
    near(c.at, times, 'queue: the time it was queued, not written');
  }
} finally {
  if (server) server.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\ncomments-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
