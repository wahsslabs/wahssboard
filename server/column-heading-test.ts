// The two forms of a column heading: `## Doing` is the one that is written, while `## 🚀
// Doing` and every alias are always read. EVERY `## Something` is a column: a name that is not
// built in gives a neutral column of one's own with an id made from the text.
//
// What this tests, each with a control the other way:
// - Every name and alias is recognised without an emoji and in any case, and the parser and
// `isColumnHeadingLine` agree.
// - With an emoji the name matches as a PREFIX, without one only EXACTLY: `## Done-criteria`
// is a column of one's own, never Done.
// - Two headings for one column, in any combination of forms, is a parse error that names both
// lines.
// - `columnHeadingLine` writes a form that the parser reads back.
// - The id is a pure function of the heading's text, and `normalizeColumnId` gives it for both
// the name and the id.
// - A name whose id is taken (`## Done.`, `## Archive`) gets the suffix `-column`: a neutral
// column, never the built-in one.
// - The header is `null` when the file starts with a column heading, so no blank line is
// added.
// - Wherever a heading stands, in a code block or a comment too, it is a column, and the file
// is byte-exact.
// - A column of one's own adds no dates, archives nothing, does not put new cards on top and
// counts in `--due`.
// - Random files against an independent reading of the format.
// - Adding, renaming and deleting a column (column-ops.ts) never changes a card and never
// takes text away.
// - The ids in the UI state follow a rename and a deletion.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlan, serializePlan, isColumnHeadingLine, columnHeadingLine, columnDef, __testing__ } from './parser.ts';
import { deriveColumnId, customColumnId, isReservedColumnId, normalizeColumnId, resolveColumn, customColumnHeadingLine, TOP_INSERT_COLUMNS, TOGGLABLE_COLUMNS, DUE_EXCLUDED_COLUMNS } from './columns.ts';
import { defaultInsertPos, defaultTargetColumn, dueCards, localDateString } from './board-rules.ts';
import { addColumn as addColumnCore, renameColumn as renameColumnCore, deleteColumn as deleteColumnCore, columnNameError, firstTextLine, __testing__ as opsTesting } from './column-ops.ts';
import { applyUiPatch, getUiState, loadUiState, removeColumnFromState, removeColumnFromUiState, renameColumnInState, renameColumnInUiState } from './ui-state.ts';

const { COLUMN_DEFS } = __testing__;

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

// A heading followed by a card. The card makes it show when something is NOT a column: then
// everything ends up in the header and the list of columns is empty.
const file = heading => ['# P', '', heading, '### Card', 'text', ''].join('\n');

// The column ids of the heading according to the parser AND to the index of lines that the
// column routes build from `isColumnHeadingLine`. If they disagree: null.
function columns(heading) {
  const src = file(heading);
  const ids = parsePlan(src).columns.map(c => c.id);
  const idx = src.split('\n').filter(l => isColumnHeadingLine(l)).length;
  return ids.length === idx ? ids : null;
}

// Run `parsePlan` and return a throw as a string, so that an unexpected one is a FAIL with a
// name and not a crash that takes the rest along.
function attempt(src) {
  try { return { ok: true, plan: parsePlan(src) }; } catch (e) { return { ok: false, error: e.message, code: e.coded?.code }; }
}

// ── 1. Without an emoji: every name and alias, in three cases ──
for (const def of COLUMN_DEFS) {
  for (const name of [def.name, ...def.aliases]) {
    for (const variant of [name, name.toUpperCase(), name.toLowerCase()]) {
      eq(columns(`## ${variant}`), [def.id], `no emoji: "## ${variant}" gives ${def.id}`);
    }
    // With an emoji the same name gives the same column.
    eq(columns(`## ${def.emoji} ${name}`), [def.id], `with emoji: "## ${def.emoji} ${name}" gives ${def.id}`);
  }
}

// Spaces after the name do not count: the text is trimmed before it is compared.
eq(columns('## Doing   '), ['doing'], 'no emoji: spaces at the end are not text');

// ── 2. A column of one's own: a similar name or a longer one is NEVER the built-in column ──
// So it adds no dates and archives nothing.
for (const [heading, id] of [
  ['## Done-criteria', 'done-criteria'],
  ['## Doing (active)', 'doing-active'],
  ['## Backlogg', 'backlogg'],
  ['## Ideas', 'ideas'],
  ['## 💡 Ideas', 'ideas'], // the right emoji, the wrong name
  ['## Pausat / under', 'pausat-under'],
]) {
  eq(columns(heading), [id], `own column: "${heading}" gives ${id}, not a built-in one`);
  eq(parsePlan(file(heading)).columns[0].custom, true, `own column: "${heading}" is marked custom`);
}
// CONTROL: a built-in one is not marked custom.
eq(parsePlan(file('## Done')).columns.map(c => [c.id, c.custom]), [['done', false]], 'own column: CONTROL "## Done" is built in');

// The SAME text after the name in both forms: with an emoji the name is a prefix, without one
// it must be exact. Each is the other's control.
eq(columns('## 📋 Backlog (prio)'), ['backlog'], 'asymmetry: with an emoji and text after the name it IS Backlog');
eq(columns('## Backlog (prio)'), ['backlog-prio'], 'asymmetry: without an emoji the same text gives a column of one\'s own, NOT Backlog');

// Doing and Later share the rocket. The name tells them apart.
eq(columns('## 🚀 Doing'), ['doing'], 'rocket: "## 🚀 Doing" gives doing');
eq(columns('## 🚀 Later'), ['later'], 'rocket: "## 🚀 Later" gives later');
eq(columns('## 🚀 Framtid'), ['later'], 'rocket: "## 🚀 Framtid" gives later');
eq(columns('## Later'), ['later'], 'rocket: "## Later" without it gives later');

// ── No name belongs to two columns ──
// The first match would win, and the other column could not be reached without an emoji.
{
  const holder = new Map();
  const collisions = [];
  for (const def of COLUMN_DEFS) {
    for (const n of new Set([def.name, ...def.aliases].map(x => x.toLowerCase()))) {
      if (holder.has(n) && holder.get(n) !== def.id) collisions.push(`${n}: ${holder.get(n)}/${def.id}`);
      holder.set(n, def.id);
    }
  }
  eq(collisions, [], 'names: no name or alias is shared by two columns');
  // CONTROL: the list is not empty.
  truthy(holder.size >= COLUMN_DEFS.length, 'names: CONTROL the table has at least one name per column');
}

// ── 3. Two headings for one column ──
// The headings are on lines 3 and 7, and the message must name exactly those: whoever edited
// the file by hand should not have to search.
for (const [a, b, what] of [
  ['## 🚀 Doing', '## 🚀 Doing', 'emoji+emoji'],
  ['## 🚀 Doing', '## Doing', 'emoji+bar'],
  ['## Doing', '## doing', 'bar+bar'],
  ['## Pausat', '## Waiting', 'alias+name'],
]) {
  const src = ['# P', '', a, '### Card one', 'text', '', b, '### Card two', 'text', ''].join('\n');
  const r = attempt(src);
  truthy(!r.ok, `duplicate (${what}): two headings for one column is a parse error`);
  truthy(!r.ok && r.error.includes('line 3 and line 7'), `duplicate (${what}): the error names both lines (got ${JSON.stringify(r.error)})`);
}
// CONTROL: seven DIFFERENT columns in mixed forms do not throw.
{
  const src = ['# P', '',
    '## 💡 Discovery', '## Backlog', '## 🚀 Doing', '## review', '## ✅ Done', '## Pausat', '## 🚀 Later', ''].join('\n');
  const r = attempt(src);
  truthy(r.ok, `duplicate: CONTROL seven different columns do not throw${r.ok ? '' : ` (${r.error})`}`);
  eq(r.ok ? r.plan.columns.map(c => c.id) : null,
    ['discovery', 'backlog', 'doing', 'review', 'done', 'waiting', 'later'],
    'duplicate: CONTROL seven different columns give seven columns in the order of the file');
}

// ── 4. columnHeadingLine ────────────────────────────────────────────────────
for (const def of COLUMN_DEFS) {
  const line = columnHeadingLine(def.id);
  eq(line, `## ${def.name}`, `columnHeadingLine(${def.id}) has no emoji`);
  eq(columns(line), [def.id], `columnHeadingLine(${def.id}) is parsed back to the same id`);
  eq(columnDef(def.id), { id: def.id, emoji: def.emoji, name: def.name }, `columnDef(${def.id}) has id, emoji and name`);
}
{
  // It must be the function's OWN error, with the id: without the check it would still throw,
  // a TypeError.
  let error = '';
  try { columnHeadingLine('ideas'); } catch (e) { error = e.message; }
  truthy(error.includes('column id: ideas'), `columnHeadingLine: an unknown id gives a named error (got ${JSON.stringify(error)})`);
  eq(columnDef('ideas'), null, 'columnDef: an unknown id gives null');
}

// Duplicates among columns of one's own: the same id is the same column.
for (const [a, b, what] of [
  ['## Ready', '## 🎯 Ready', 'bar+emoji'],
  ['## Ready', '## ready!', 'case and punctuation'],
  ['## Klar för test', '## klar-för-test', 'name+id'],
  ['## Caf\u00e9', '## Cafe\u0301', 'NFC+NFD'],
  ['## 🚀', '## col-1f680', 'only an emoji + its id'],
]) {
  const src = ['# P', '', a, '### Card one', 'text', '', b, '### Card two', 'text', ''].join('\n');
  const r = attempt(src);
  truthy(!r.ok, `duplicate own (${what}): two headings with the same id is a parse error`);
  truthy(!r.ok && r.error.includes('line 3 and line 7') && r.error.includes(JSON.stringify(a)) && r.error.includes(JSON.stringify(b)),
    `duplicate own (${what}): the error names both lines and both headings (got ${JSON.stringify(r.error)})`);
  truthy(!r.ok && r.code === 'plan-column-same-id', `duplicate own (${what}): the error has the code for two own headings with the same id`);
}
// CONTROL: two DIFFERENT columns of one's own do not throw.
{
  const r = attempt(['# P', '', '## Ready', '### Card one', 'text', '', '## Ready for deploy', '### Card two', 'text', ''].join('\n'));
  eq(r.ok ? r.plan.columns.map(c => [c.id, c.cards.map(k => k.title)]) : r.error,
    [['ready', ['Card one']], ['ready-for-deploy', ['Card two']]], 'duplicate own: CONTROL two different ones give two columns');
}

// ── 5. The id ──
// The expected values are literal, not worked out with the function itself.
for (const [text, id] of [
  ['Klar för test', 'klar-för-test'],
  ['準備完了', '準備完了'],
  ['🎯 Ready', 'ready'],
  ['Ready!', 'ready'],
  ['Ready for deploy', 'ready-for-deploy'],
  ['Done-criteria', 'done-criteria'],
  ['  Space   runt  ', 'space-runt'],
  ['A/B-test (v2)', 'a-b-test-v2'],
  ['ÅÄÖ', 'åäö'],
  ['🚀', 'col-1f680'],
  ['⏸️', 'col-23f8-fe0f'],
  ['!!!', 'col-21-21-21'],
  ['İstanbul', 'i\u0307stanbul'],
  ['Caf\u00e9', 'caf\u00e9'],
  ['Cafe\u0301', 'caf\u00e9'],
  ['ΟΔΟΣ', 'οδος'],
  ['Sprint 12', 'sprint-12'],
  // The variation selector after an emoji (U+FE0F) and the keycap sign are combining
  // characters but never part of an id.
  ['🎯\ufe0f Mål', 'mål'],
  ['1\ufe0f\u20e3 Först', '1-först'],
  ['\u0301a', 'a'],
  // An enclosing character without a selector between: only its class sets it apart.
  ['1\u20e3 Först', '1-först'],
  ['A\u20dd Plan', 'a-plan'],
] as [string, string][]) {
  eq(deriveColumnId(text), id, `id: ${JSON.stringify(text)} gives ${JSON.stringify(id)}`);
  eq(deriveColumnId(id), id, `id: ${JSON.stringify(id)} is its own id (idempotent)`);
}
eq(deriveColumnId(''), '', 'id: an empty text gives an empty string, not "col-"');
eq(deriveColumnId('   '), '', 'id: only spaces give an empty string');

// Random numbers with a seed, so that a failure can be run again.
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
{
  // Properties over random heading texts from a mixed alphabet.
  const random = prng(20261224);
  const alphabet = [...'abcXYZåäöÅÄÖ019 -_/().,:;!?#*<>&\'"', 'é', 'e\u0301', 'İ', 'ß', 'Σ', 'ς', '準', '備', '🚀', '🎯', '\u200d', '\ufe0f', '\t'];
  const error: string[] = [];
  let own = 0;
  for (let n = 0; n < 4000; n++) {
    const length = 1 + Math.floor(random() * 12);
    let text = '';
    for (let i = 0; i < length; i++) text += alphabet[Math.floor(random() * alphabet.length)];
    if (text.trim() === '') continue;
    const id = deriveColumnId(text);
    if (id === '') error.push(`empty id for ${JSON.stringify(text)}`);
    if (deriveColumnId(id) !== id) error.push(`not idempotent: ${JSON.stringify(text)} → ${JSON.stringify(id)} → ${JSON.stringify(deriveColumnId(id))}`);
    if (!/^[\p{L}\p{M}\p{N}-]+$/u.test(id) || /^-|-$|--/.test(id) || /(^|-)\p{M}/u.test(id) || /\p{Variation_Selector}/u.test(id)) error.push(`characters that are not allowed in the id ${JSON.stringify(id)} for ${JSON.stringify(text)}`);
    if (id !== id.toLowerCase() || id !== id.normalize('NFC')) error.push(`id not lower case and NFC: ${JSON.stringify(id)}`);
    // The same column as the parser gives for the heading, and found by both name and id.
    const col = resolveColumn(text);
    if (isReservedColumnId(col.id)) error.push(`taken id ${col.id} for ${JSON.stringify(text)}`);
    if (customColumnId(col.id) !== col.id) error.push(`the column's id is not its own id: ${col.id}`);
    if (col.custom) own++;
    if (normalizeColumnId(col.name) !== col.id) error.push(`normalizeColumnId(name) ≠ id for ${JSON.stringify(text)}: ${normalizeColumnId(col.name)} / ${col.id}`);
    if (normalizeColumnId(col.id) !== col.id) error.push(`normalizeColumnId(id) ≠ id for ${JSON.stringify(text)}: ${normalizeColumnId(col.id)} / ${col.id}`);
    const line = customColumnHeadingLine(text);
    const read = attempt(['# P', '', line, ''].join('\n'));
    if (!read.ok || read.plan.columns.length !== 1 || read.plan.columns[0].id !== col.id) error.push(`the parser does not give ${col.id} for ${JSON.stringify(line)}`);
  }
  eq(error.slice(0, 5), [], 'id: the properties hold over random heading texts');
  truthy(own > 3000, `id: CONTROL the random texts gave columns of one's own (${own})`);
}

eq(['Review', 'DONE', 'pausat', 'Framtid', 'backlog'].map(x => normalizeColumnId(x)), ['review', 'done', 'waiting', 'later', 'backlog'],
  'normalizeColumnId: built-in ids, any case and old ids');
eq([normalizeColumnId(undefined), normalizeColumnId(null), normalizeColumnId(3), normalizeColumnId(''), normalizeColumnId(' ')], [undefined, null, 3, '', ' '],
  'normalizeColumnId: what is not a string, and empty text, pass untouched');
eq(['constructor', '__proto__', 'toString'].map(x => normalizeColumnId(x)), ['constructor', 'proto', 'tostring'],
  'normalizeColumnId: an object\'s own keys are ordinary strings, never a function');
// Every name and alias points to its built-in column, with an emoji too.
for (const def of COLUMN_DEFS) {
  for (const name of [def.name, ...def.aliases]) {
    eq([normalizeColumnId(name), normalizeColumnId(`${def.emoji} ${name}`)], [def.id, def.id], `normalizeColumnId: "${name}" gives ${def.id} in both forms`);
  }
}
eq([normalizeColumnId('Ready for deploy'), normalizeColumnId('ready-for-deploy'), normalizeColumnId('READY FOR DEPLOY')],
  ['ready-for-deploy', 'ready-for-deploy', 'ready-for-deploy'], 'normalizeColumnId: name, id and capitals give the same own column');

// ── 6. A taken id gets the suffix `-column` and is never a parse error ──
// A handwritten `## Archive` must not make the board unreadable.
for (const [heading, id] of [
  ['## Done.', 'done-column'],
  ['## 🎉 Done', 'done-column'],
  ['## 📋 Doing', 'doing-column'], // the wrong emoji before a built-in name
  ['## Backlog!', 'backlog-column'],
  ['## Pausat!', 'pausat-column'],
  ['## (Framtid)', 'framtid-column'],
  ['## Archive', 'archive-column'],
  ['## archive', 'archive-column'],
] as [string, string][]) {
  const name = heading.slice(3);
  const r = attempt(['# P', '', '## Review', '', heading, '### Card', 'text', ''].join('\n'));
  eq(r.ok ? r.plan.columns.map(c => [c.id, c.custom, c.name, c.cards.length]) : r.error, [['review', false, 'Review', 0], [id, true, name, 1]],
    `taken id: "${heading}" is a column of one's own with the id ${id}`);
  // The column is found by its name and its id, and the id is its own id.
  eq([normalizeColumnId(name), normalizeColumnId(id), normalizeColumnId(id.toUpperCase()), customColumnId(id)], [id, id, id, id], `taken id: ${id} is found by the name "${name}" and by the id`);
  truthy(!isReservedColumnId(id), `taken id: ${id} is not taken itself`);
}
// The built-in name and id NEVER lead to the column with the suffix.
eq(['done', 'Done', 'DONE', '✅ Done', 'doing', 'Doing', 'backlog', 'Backlog'].map(x => normalizeColumnId(x)), ['done', 'done', 'done', 'done', 'doing', 'doing', 'backlog', 'backlog'],
  'taken id: the built-in name and id give the built-in column, never the one with the suffix');
eq(['pausat', 'Pausat', 'framtid', 'Framtid'].map(x => normalizeColumnId(x)), ['waiting', 'waiting', 'later', 'later'], 'taken id: the old ids give Waiting and Later, never the column with the suffix');
// `## Done.` beside `## Done`: two columns, and only the built-in one adds dates.
{
  const src = ['# P', '', '## Backlog', '', '### Card', 'text', '- **Id:** k:1', '', '## Done', '', '## Done.', ''].join('\n');
  const p = parsePlan(src);
  eq(p.columns.map(c => [c.id, c.custom]), [['backlog', false], ['done', false], ['done-column', true]], 'taken id: "## Done." beside "## Done" gives two columns');
  const move = (to: string) => parsePlan(serializePlan(p, p.columns.map(c => ({ id: c.id, cards: c.id === to ? [{ id: 'k:1' }] : [] })))).columns.find(c => c.id === to).cards[0];
  eq([move('done-column').done, move('done-column').started], [null, null], 'taken id: a move to "## Done." adds no date');
  truthy(move('done').done !== null, 'taken id: CONTROL a move to "## Done" adds Completed');
  eq([defaultInsertPos('done-column', [{ isHeader: false }]), dueCards([{ id: 'done-column', cards: [{ id: 'x', isHeader: false, planned: '2020-01-01', title: 'X' }] }], '2026-12-24').length], [1, 1],
    'taken id: the column with the suffix does not put cards on top, and counts in due');
}
// Two headings that get the SAME id are still a parse error, with lines and advice.
for (const [a, b, id] of [
  ['## Archive', '## Archive column', 'archive-column'],
  ['## Done.', '## 🎉 Done', 'done-column'],
  ['## Done!', '## done-column', 'done-column'],
]) {
  const r = attempt(['# P', '', a, '### Card one', 'text', '', b, '### Card two', 'text', ''].join('\n'));
  truthy(!r.ok && r.error.includes('line 3 and line 7') && r.error.includes(`"${id}"`) && r.error.includes(JSON.stringify(a)) && r.error.includes(JSON.stringify(b)) && r.code === 'plan-column-same-id',
    `taken id: ${a} beside ${b} is a duplicate error with lines, id and code (got ${JSON.stringify(r.ok ? 'ok' : r.error)})`);
}
// CONTROL: every built-in id and the old ones are taken, one of one's own is not.
eq([...COLUMN_DEFS.map(d => d.id), 'pausat', 'framtid', 'archive'].filter(id => !isReservedColumnId(id)), [], 'taken id: CONTROL every built-in and old id is taken');
eq([isReservedColumnId('ready'), isReservedColumnId('done-criteria'), isReservedColumnId('constructor'), isReservedColumnId('toString')], [false, false, false, false], 'taken id: CONTROL an own id is free');
eq([customColumnId('Ready'), customColumnId('Done-criteria'), customColumnId(''), deriveColumnId('Done.')], ['ready', 'done-criteria', '', 'done'], 'taken id: CONTROL only a taken id gets the suffix, the raw id is unchanged');

// ── 7. The header ──
const sameOrder = plan => plan.columns.map(c => ({ id: c.id, cards: c.cards.map(k => ({ id: k.id })) }));
const around = (src: string) => { const p = parsePlan(src); return serializePlan(p, sameOrder(p)); };
{
  const withoutHeader = '## Backlog\n\n### Card\ntext\n- **Id:** k-1\n\n## Ready\n';
  eq(parsePlan(withoutHeader).header, null, 'header: a file that starts with a column heading has the header null');
  eq(around(withoutHeader), withoutHeader, 'header: the file is written back without a blank line at the start');
  eq(serializePlan(parsePlan(withoutHeader), []), withoutHeader, 'header: with an empty layout (withPlan) the text is unchanged too');
  // Not the same as a file whose FIRST line is blank: that line belongs to the file and stays.
  const emptyFirst = `\n${withoutHeader}`;
  eq(parsePlan(emptyFirst).header, '', 'header: CONTROL a blank first line is an empty header, not null');
  eq(around(emptyFirst), emptyFirst, 'header: CONTROL a blank first line is kept');
  const withHeader = `# P\n\nIntro.\n\n${withoutHeader}`;
  eq(parsePlan(withHeader).header, '# P\n\nIntro.\n', 'header: CONTROL an ordinary header is read');
  eq(around(withHeader), withHeader, 'header: CONTROL an ordinary header is kept');
  const ownFirst = '## 🚀\n\n### Card\ntext\n- **Id:** k-2\n';
  eq([parsePlan(ownFirst).header, parsePlan(ownFirst).columns.map(c => c.id), around(ownFirst)], [null, ['col-1f680'], ownFirst], 'header: an own column first in the file gives null too');
}

// ── 8. Where the heading stands ──
{
  // Before the first built-in column: an own column with the prose as its preamble.
  const before = ['# P', '', '## About the project', 'Free prose about the project.', '', '- an item', '', '## Backlog', '', '### Card', 'text', '- **Id:** k-1', ''].join('\n');
  const p = parsePlan(before);
  eq(p.columns.map(c => [c.id, c.name, c.cards.length, c.preamble]),
    [['about-the-project', 'About the project', 0, 'Free prose about the project.\n\n- an item\n'], ['backlog', 'Backlog', 1, '']],
    'place: a heading before the first column becomes an empty own column with the prose as preamble');
  eq(around(before), before, 'place: a heading before the first column makes a byte-exact round trip');

  // In the middle of a column: the heading takes over the cards below it.
  const middle = ['# P', '', '## Backlog', '', '### One', 'text', '- **Id:** k-1', '', '## Klar för test', '', '### Two', 'text', '- **Id:** k-2', '', '### Three', 'text', '- **Id:** k-3', ''].join('\n');
  eq(parsePlan(middle).columns.map(c => [c.id, c.cards.map(k => k.title)]), [['backlog', ['One']], ['klar-för-test', ['Two', 'Three']]],
    'place: a heading in the middle of a column takes over the cards below it');
  eq(around(middle), middle, 'place: a heading in the middle of a column makes a byte-exact round trip');

  // In a code block and in a comment the line is still a column, as for the built-in names
  // (CONTROL below), and the repair's report says so (repair-test.ts).
  const code = ['# P', '', '## Backlog', '', '### Card', 'See the example:', '- **Id:** k-1', '', '```', '## Example', '```', '', '<!--', '## Hidden', '-->', '', '## Done', ''].join('\n');
  eq(parsePlan(code).columns.map(c => c.id), ['backlog', 'example', 'hidden', 'done'], 'place: headings in a code block and in a comment are columns');
  eq(around(code), code, 'place: headings in a code block and in a comment make a byte-exact round trip');
  const builtInComment = ['# P', '', '## Backlog', '', '<!--', '## Later', '-->', ''].join('\n');
  eq(parsePlan(builtInComment).columns.map(c => c.id), ['backlog', 'later'], 'place: CONTROL a built-in heading in a comment is a column');

  // Not a heading: an empty `## `, `##Text`, an indented line.
  const not = ['# P', '', '## Backlog', '', '### Card', 'text', '## ', '##Text', ' ## Indented', '- **Id:** k-1', ''].join('\n');
  eq(parsePlan(not).columns.map(c => [c.id, c.cards.length]), [['backlog', 1]], 'place: an empty "## ", "##Text" and an indented line are no columns');
  eq(around(not), not, 'place: the lines that are not headings are kept byte-exact');

  // A file with only own columns and no cards, with Swedish letters and emoji.
  const onlyOwn = ['## To do', '', '## Ongoing 🔧', '', '## Finished ✔', ''].join('\n');
  eq(parsePlan(onlyOwn).columns.map(c => [c.id, c.name, c.custom, c.emoji, c.writable, c.cards.length]),
    [['to-do', 'To do', true, '', true, 0], ['ongoing', 'Ongoing 🔧', true, '', true, 0], ['finished', 'Finished ✔', true, '', true, 0]],
    'place: an empty file with only own columns gives them in the order of the file');
  eq(around(onlyOwn), onlyOwn, 'place: an empty file with only own columns makes a byte-exact round trip');
}

// ── 9. Own columns are neutral ──
{
  const today = localDateString();
  const src = ['# P', '',
    '## Backlog', '', '### B', 'text', '- **Planned:** 2020-01-01', '- **Id:** k-b', '',
    '## Doing', '', '### D', 'text', '- **Started:** 2026-01-02', '- **Id:** k-d', '',
    '## Ready for deploy', '', '### R', 'text', '- **Planned:** 2020-01-01', '- **Id:** k-r', '',
    '## Done', '', '### Finished', 'text', '- **Completed:** 2026-01-03', '- **Id:** k-finished', ''].join('\n');
  const move = (cardId: string, to: string, text = src) => {
    const p = parsePlan(text);
    const layout = p.columns.map(c => ({ id: c.id, cards: c.cards.filter(k => k.id !== cardId).map(k => ({ id: k.id })) }));
    layout.find(c => c.id === to).cards.unshift({ id: cardId });
    return serializePlan(p, layout);
  };
  const card = (text: string, id: string) => {
    for (const c of parsePlan(text).columns) for (const k of c.cards) if (k.id === id) return { col: c.id, started: k.started, done: k.done };
    return null;
  };
  // To an own column: no date.
  eq(card(move('k-b', 'ready-for-deploy'), 'k-b'), { col: 'ready-for-deploy', started: null, done: null }, 'neutral: a move to an own column adds no date');
  // CONTROL: the same move to Doing and Done does.
  eq(card(move('k-b', 'doing'), 'k-b'), { col: 'doing', started: today, done: null }, 'neutral: CONTROL a move to Doing adds Started');
  eq(card(move('k-b', 'done'), 'k-b'), { col: 'done', started: null, done: today }, 'neutral: CONTROL a move to Done adds Completed');
  // From Done to an own column: Completed is removed, which is Done's rule.
  eq(card(move('k-finished', 'ready-for-deploy'), 'k-finished'), { col: 'ready-for-deploy', started: null, done: null }, 'neutral: a move from Done to an own column removes Completed');
  // From Doing to an own column: Started stays.
  eq(card(move('k-d', 'ready-for-deploy'), 'k-d'), { col: 'ready-for-deploy', started: '2026-01-02', done: null }, 'neutral: a move from Doing to an own column keeps Started');
  const iDone = move('k-r', 'done');
  eq(card(iDone, 'k-r'), { col: 'done', started: null, done: today }, 'neutral: a move from an own column to Done adds Completed');
  eq(card(move('k-r', 'ready-for-deploy', iDone), 'k-r'), { col: 'ready-for-deploy', started: null, done: null }, 'neutral: and back again removes it');
  // A move only touches the card that moves: every other line stays.
  {
    const out = move('k-b', 'ready-for-deploy');
    eq([...out.split('\n')].sort(), [...src.split('\n')].sort(), 'neutral: a move to an own column changes no lines, only their order');
  }

  // The sets for "on top", "optional" and "not in due" only have built-in ids.
  eq([[...TOP_INSERT_COLUMNS], [...TOGGLABLE_COLUMNS], [...DUE_EXCLUDED_COLUMNS]], [['doing', 'review', 'done'], ['discovery', 'waiting', 'later'], ['done']],
    'neutral: the sets have exactly the built-in ids');
  const withHeading = [{ isHeader: false }, { isHeader: true }, { isHeader: false }];
  eq([defaultInsertPos('ready-for-deploy', withHeading), defaultInsertPos('ready-for-deploy', [{ isHeader: false }]), defaultInsertPos('backlog', withHeading)], [1, 1, 1],
    'neutral: a new card in an own column goes before the first heading, or else last, as in Backlog');
  eq([defaultInsertPos('doing', withHeading), defaultInsertPos('review', withHeading), defaultInsertPos('done', withHeading)], [0, 0, 0], 'neutral: CONTROL Doing, Review and Done put the card on top');
  // --due: the card in the own column is included, the one in Done is not.
  const overdue = dueCards(parsePlan(move('k-b', 'done')).columns, '2026-12-24');
  eq(overdue.map(d => [d.id, d.column]), [['k-r', 'ready-for-deploy']], 'neutral: a card that is due in an own column counts, one in Done does not');

  // Without Backlog: the file's first column.
  eq([defaultTargetColumn('backlog', ['to-do', 'finished']), defaultTargetColumn('backlog', ['to-do', 'backlog']), defaultTargetColumn('backlog', [])],
    ['to-do', 'backlog', 'backlog'], 'neutral: without Backlog the file\'s first column is chosen, with it Backlog');
}

// ── 10. Random files against an independent reading ──
// It has simple rules of its own: a line that starts with exactly `## ` and then something
// other than a space is a column, a line that starts with `### ` is a card. The id of each
// heading is in the table, written by hand. The parser must give the same columns with the
// same cards, and the file must make a byte-exact round trip, also after a card has moved.
{
  const HEADINGS: [string, string][] = [
    ['## Backlog', 'backlog'], ['## 📋 Backlog (prio)', 'backlog'], ['## 🚀 Doing', 'doing'], ['## doing', 'doing'],
    ['## Review', 'review'], ['## ✅ Done', 'done'], ['## Done', 'done'], ['## Pausat / under utredning', 'waiting'],
    ['## 🚀 Framtid (väntar på beslut/data)', 'later'], ['## 💡 Discovery', 'discovery'],
    ['## Ready for deploy', 'ready-for-deploy'], ['## Klar för test', 'klar-för-test'], ['## 🎯 Mål', 'mål'],
    ['## Backlog (prio)', 'backlog-prio'], ['## Done-criteria', 'done-criteria'], ['## 準備完了', '準備完了'],
    ['## 🚀', 'col-1f680'], ['## QA / Test', 'qa-test'], ['##   Indrag   ', 'indrag'], ['## Sprint 12', 'sprint-12'],
  ];
  const FILLER = ['', '', 'Free prose.', '<!-- comment -->', '---', '- an item', '##', '## ', '##Text', '##### deep heading', 'text with ## halfway'];
  const random = prng(8675309);
  const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
  const error: string[] = [];
  let withOwn = 0, moves = 0;
  for (let n = 0; n < 400; n++) {
    const lines: string[] = [];
    // Sometimes no header at all, so that the file starts with a column heading.
    if (random() < 0.7) { lines.push('# Project', ''); for (let i = Math.floor(random() * 3); i > 0; i--) lines.push(pick(FILLER.filter(f => !f.startsWith('## ') || f === '## '))); }
    const taken = new Set<string>();
    const expected: { id: string; cards: string[]; }[] = [];
    let cardNo = 0;
    const count = 1 + Math.floor(random() * 6);
    for (let k = 0; k < count; k++) {
      const [heading, id] = pick(HEADINGS);
      if (taken.has(id)) continue;
      taken.add(id);
      lines.push(heading);
      const col = { id, cards: [] as string[] };
      expected.push(col);
      for (let i = Math.floor(random() * 3); i > 0; i--) lines.push(pick(FILLER));
      for (let i = Math.floor(random() * 4); i > 0; i--) {
        const title = `Card ${++cardNo}`;
        col.cards.push(title);
        lines.push(`### ${title}`, 'description', `- **Id:** s-${n}-${cardNo}`);
        for (let j = Math.floor(random() * 3); j > 0; j--) lines.push(pick(FILLER));
      }
    }
    if (expected.length === 0) continue;
    const text = `${lines.join('\n')}\n`;
    // An independent count of the heading lines.
    const countedHeadings = text.split('\n').filter(l => l.startsWith('## ') && l.slice(3).trim() !== '').length;
    if (countedHeadings !== expected.length) { error.push(`file ${n}: counted ${countedHeadings} headings, the generator made ${expected.length}`); continue; }
    const r = attempt(text);
    if (!r.ok) { error.push(`file ${n}: the parser threw: ${r.error}`); continue; }
    const got = r.plan.columns.map(c => ({ id: c.id, cards: c.cards.map(k => k.title) }));
    if (JSON.stringify(got) !== JSON.stringify(expected)) { error.push(`file ${n}: ${JSON.stringify(got)} ≠ ${JSON.stringify(expected)}\n${text}`); continue; }
    if (r.plan.columns.some(c => c.custom)) withOwn++;
    const out = serializePlan(r.plan, sameOrder(r.plan));
    if (out !== text) { error.push(`file ${n}: round trip not byte-exact\n${JSON.stringify(text)}\n${JSON.stringify(out)}`); continue; }
    if (text.startsWith('## ') !== (r.plan.header === null)) error.push(`file ${n}: the header ${JSON.stringify(r.plan.header)} does not match the file's first line`);
    // Move a random card to another random column: every card is still there exactly once, in
    // the expected column, and no other line than the dates has come or gone.
    const allCardsIn = r.plan.columns.flatMap(c => c.cards.map(k => ({ id: k.id, title: k.title, from: c.id })));
    if (allCardsIn.length === 0 || r.plan.columns.length < 2) continue;
    const card = pick(allCardsIn);
    const to = pick(r.plan.columns.filter(c => c.id !== card.from)).id;
    const layout = r.plan.columns.map(c => ({ id: c.id, cards: c.cards.filter(k => k.id !== card.id).map(k => ({ id: k.id })) }));
    layout.find(c => c.id === to).cards.push({ id: card.id });
    const moved = serializePlan(r.plan, layout);
    const after = attempt(moved);
    if (!after.ok) { error.push(`file ${n}: the move gave an unreadable file: ${after.error}`); continue; }
    moves++;
    const expectedAfter = expected.map(c => ({ id: c.id, cards: c.cards.filter(t => t !== card.title).concat(c.id === to ? [card.title] : []) }));
    const gotAfter = after.plan.columns.map(c => ({ id: c.id, cards: c.cards.map(k => k.title) }));
    if (JSON.stringify(gotAfter) !== JSON.stringify(expectedAfter)) error.push(`file ${n}: after moving ${card.title} to ${to}: ${JSON.stringify(gotAfter)} ≠ ${JSON.stringify(expectedAfter)}`);
    // Blank lines do not count: the joint between a column heading, preamble and cards may
    // gain or lose one in a move.
    const withoutStamps = (t: string) => t.split('\n').filter(l => l !== '' && !/^- \*\*(Started|Completed):\*\* /.test(l)).sort();
    if (JSON.stringify(withoutStamps(moved)) !== JSON.stringify(withoutStamps(text))) error.push(`file ${n}: the move changed other lines than dates and blank lines`);
    const stamps = moved.split('\n').filter(l => /^- \*\*(Started|Completed):\*\* /.test(l)).length;
    const expectedStamps = to === 'doing' || to === 'done' ? 1 : 0;
    if (stamps !== expectedStamps) error.push(`file ${n}: a move to ${to} gave ${stamps} dates, expected ${expectedStamps}`);
  }
  eq(error.slice(0, 3), [], 'random: the files give the expected columns and cards, make a byte-exact round trip and stand a move');
  truthy(withOwn > 100 && moves > 100, `random: CONTROL the files had own columns (${withOwn}) and cards were moved (${moves})`);
}

// ── 11. Adding, renaming and deleting a column ──
// The answers are untyped here: the tests look at the error's fields and the result's in one
// expression, and this program is type-checked in loose mode, where `ok` does not narrow the
// union.
const addColumn = addColumnCore as (...a: Parameters<typeof addColumnCore>) => any;
const renameColumn = renameColumnCore as (...a: Parameters<typeof renameColumnCore>) => any;
const deleteColumn = deleteColumnCore as (...a: Parameters<typeof deleteColumnCore>) => any;
{
  // The file: a header, built-in and own columns, cards, a comment and prose.
  const FILE = ['# P', '', 'Intro.', '',
    '## Backlog', '', '### One', 'text one', '- **Id:** k:1', '',
    '## Ready for deploy', '', '<!-- waiting for the printer -->', '', '### Two', 'text two', '- **Id:** k:2', '',
    '## Empty own', '',
    '## Notes', '', 'Free prose that looks empty on the board.', '',
    '## Only comment', '', '<!-- nothing here -->', '---', '',
    '## Done', '', '### Three', 'text three', '- **Completed:** 2026-01-03', '- **Id:** k:3', ''].join('\n');
  const plan = () => parsePlan(FILE);
  const state = (text: string) => parsePlan(text).columns.map(c => [c.id, c.cards.map(k => k.title)]);
  const card = (text: string) => parsePlan(text).columns.flatMap(c => c.cards.map(k => `${c.id}|${k.id}|${k.raw.trimEnd()}`));
  const withoutLine = (text: string, line: string) => { const l = text.split('\n'); l.splice(l.indexOf(line), 1); return l; };
  const nonEmpty = (text: string) => text.split('\n').filter(l => l !== '');
  eq(around(FILE), FILE, 'ops: CONTROL the fixture makes a byte-exact round trip (the cores get the serialised text)');

  // The form of the name.
  for (const [name, del] of [
    ['', 'empty'], ['   ', 'empty'], ['a\nb', 'single line'], ['a\rb', 'single line'], ['a\u2028b', 'single line'],
    ['a\u0007b', 'control'], ['# Heading', "without '#'"], ['#', "without '#'"], ['<b>Fet</b>', '<b>'], ['Ready <br>', '<br>'],
    ['Left <!-- hidden', 'comment marker'], ['Arrow --> hit', 'comment marker'], [42, 'string'], [null, 'string'], [undefined, 'string'],
  ] as [unknown, string][]) {
    const error = columnNameError(name);
    truthy(error !== null && error.includes(del), `ops name: ${JSON.stringify(name)} is rejected (${JSON.stringify(error)})`);
  }
  eq(['Ready for deploy', 'Klar för test 🧪', '準備完了', '🚀', 'A < B', 'Code `<b>`', '  Is trimmed  '].map(columnNameError), [null, null, null, null, null, null, null],
    'ops name: CONTROL ordinary names, emoji, a loose < and a tag in backticks are accepted');

  // ADD: an own name goes just before Done, and never after it.
  {
    const r = addColumn(plan(), FILE, { name: 'Klar för test 🧪' });
    truthy(r.ok, `ops add: an own name is added (${JSON.stringify(r)})`);
    if (r.ok) {
      eq(r.column, { id: 'klar-för-test', name: 'Klar för test 🧪', custom: true }, 'ops add: the answer has id, name and custom');
      eq(r.out, FILE.replace('## Done', '## Klar för test 🧪\n\n## Done'), 'ops add: the heading is just before Done, with a blank line on each side');
      eq(card(r.out), card(FILE), 'ops add: no card changed');
    }
  }
  // Before a given column, by name, id or in capitals.
  for (const before of ['Done', 'done', 'DONE']) {
    const r = addColumn(plan(), FILE, { name: 'Proofreading', before });
    eq(r.ok ? state(r.out).map(c => c[0]) : r, ['backlog', 'ready-for-deploy', 'empty-own', 'notes', 'only-comment', 'proofreading', 'done'], `ops add: --before ${before} puts the column before Done`);
    if (r.ok) eq([nonEmpty(r.out), card(r.out)], [nonEmpty(FILE.replace('## Done', '## Proofreading\n## Done')), card(FILE)], `ops add: --before ${before} changes no other line and no card`);
  }
  {
    const r = addColumn(plan(), FILE, { name: 'First', before: 'backlog' });
    eq(r.ok ? [state(r.out)[0], parsePlan(r.out).header] : r, [['first', []], '# P\n\nIntro.\n'], 'ops add: before the first column the header stays');
    const r2 = addColumn(plan(), FILE, { name: 'X', before: 'No such' });
    eq([r2.ok, !r2.ok && r2.status, !r2.ok && r2.error.includes('no-such') && r2.error.includes('ready-for-deploy')], [false, 400, true], 'ops add: an unknown before gives 400 that lists the file\'s columns');
    const r3 = addColumn(plan(), FILE, { name: 'X', before: '  ' });
    eq([r3.ok, !r3.ok && r3.status], [false, 400], 'ops add: an empty before gives 400');
  }
  {
    const after = `${FILE}\n## Later\n\n## Shipped\n`;
    const add = (text: string, body: object) => { const r = addColumn(parsePlan(text), text, body); return r.ok ? state(r.out).map(c => c[0]) : [r.status, r.error]; };
    for (const before of ['later', 'shipped']) {
      const r = add(after, { name: 'X', before });
      eq([r[0], /Done is the last step/.test(String(r[1]))], [400, true], `ops add: a place after Done is refused (before ${before})`);
    }
    eq(add(after, { name: 'X' }).slice(-4), ['x', 'done', 'later', 'shipped'], 'ops add: without a place it goes before Done, and a column that is already after Done stays');
    eq(add(after, { name: 'Waiting', before: 'later' }).slice(-4), ['done', 'waiting', 'later', 'shipped'], 'ops add: CONTROL Waiting can stand after Done, as it is drawn before Backlog');
    const noDone = '# P\n\n## Backlog\n\n## Doing\n';
    eq(add(noDone, { name: 'X' }), ['backlog', 'doing', 'x'], 'ops add: in a file without Done it goes last');
    eq(add(noDone, { name: 'X', before: 'doing' }), ['backlog', 'x', 'doing'], 'ops add: … and any place can be chosen');
  }
  // A built-in name that is missing goes to its place in the standard order, also among own
  // columns: Doing before Done, Waiting after Done, Discovery first.
  {
    const doing = addColumn(plan(), FILE, { name: 'doing' });
    eq(doing.ok ? [doing.column, state(doing.out).map(c => c[0])] : doing,
      [{ id: 'doing', name: 'Doing', custom: false }, ['backlog', 'ready-for-deploy', 'empty-own', 'notes', 'only-comment', 'doing', 'done']],
      'ops add: the name Doing gives the built-in column, before Done');
    truthy(doing.ok && doing.out.includes('\n## Doing\n'), 'ops add: a built-in column is written in its standard form, however the name was written');
    const waiting = addColumn(plan(), FILE, { name: '⏸️ Pausat' });
    eq(waiting.ok ? [waiting.column.id, state(waiting.out).map(c => c[0]).at(-1), waiting.out.includes('\n## Waiting\n')] : waiting, ['waiting', 'waiting', true], 'ops add: an alias with an emoji gives Waiting, last, in the standard form');
    const disc = addColumn(plan(), FILE, { name: 'Discovery' });
    eq(disc.ok ? state(disc.out)[0][0] : disc, 'discovery', 'ops add: Discovery goes before Backlog');
    // The columnId of an old client still works.
    const old = addColumn(plan(), FILE, { columnId: 'pausat' });
    eq(old.ok ? [old.column, state(old.out).map(c => c[0]).at(-1)] : old, [{ id: 'waiting', name: 'Waiting', custom: false }, 'waiting'], 'ops add: columnId with an old id works');
    eq(old.ok && waiting.ok && old.out === waiting.out, true, 'ops add: columnId and the name give the same file');
  }
  // Rejections: none of them gives any text to write.
  for (const [body, status, del, what] of [
    [{ columnId: 'backlog' }, 400, 'column-protected', 'columnId for a required column'],
    [{ columnId: 'ready' }, 400, 'column-protected', 'columnId for an own id'],
    [{}, 400, 'column-protected', 'neither columnId nor name'],
    [{ columnId: 'waiting', name: 'Waiting' }, 400, 'not both', 'both columnId and name'],
    [{ name: 'Ready for deploy' }, 409, "'ready-for-deploy' already exists", 'an own name that exists'],
    [{ name: 'READY, for deploy!' }, 409, "'ready-for-deploy' already exists", 'another name with the same id'],
    [{ name: 'Backlog' }, 409, "'backlog' already exists", 'a built-in name that exists'],
    [{ name: 'a\nb' }, 400, 'single line', 'a line break'],
    [{ name: '# Heading' }, 400, "without '#'", 'a # at the start'],
    [{ name: '<b>x</b>' }, 400, 'HTML', 'HTML'],
  ] as [Record<string, unknown>, number, string, string][]) {
    const r = addColumn(plan(), FILE, body);
    eq([r.ok, !r.ok && r.status, !r.ok && (r.code === del || r.error.includes(del))], [false, status, true], `ops add: ${what} is rejected with ${status} (${!r.ok && r.error})`);
  }
  // A name whose id is taken works like any other: the column gets the id with the suffix, the
  // same one that the parser gives the heading.
  for (const [name, id] of [['Done.', 'done-column'], ['Archive', 'archive-column'], ['🎉 Done', 'done-column']]) {
    const r = addColumn(plan(), FILE, { name: name });
    eq(r.ok ? [r.column, state(r.out).at(-2), card(r.out)] : r, [{ id, name: name, custom: true }, [id, []], card(FILE)], `ops add: the name "${name}" gives an own column with the id ${id}`);
    const d = renameColumn(plan(), FILE, 'empty-own', name);
    eq(d.ok ? [d.column, d.previousId, state(d.out).map(c => c[0]).includes(id)] : d, [{ id, name: name, custom: true }, 'empty-own', true], `ops rename: to the name "${name}" gives the id ${id}`);
  }
  {
    // If the column exists it is the id that collides, for another name too.
    const withArchive = `${FILE}\n## Archive\n`;
    for (const name of ['Archive', 'Archive column', 'archive-column']) {
      const r = addColumn(parsePlan(withArchive), withArchive, { name: name });
      eq([r.ok, r.status, String(r.error).includes("'archive-column' already exists")], [false, 409, true], `ops add: "${name}" beside "## Archive" gives 409 on the id (${r.error})`);
      const d = renameColumn(parsePlan(withArchive), withArchive, 'empty-own', name);
      eq([d.ok, d.status], [false, 409], `ops rename: to "${name}" beside "## Archive" gives 409`);
    }
    // And it is deleted like any other empty own column, by its name.
    const removed = deleteColumn(parsePlan(withArchive), withArchive, 'Archive');
    eq(removed.ok ? [removed.columnId, around(removed.out) === removed.out, card(removed.out)] : removed, ['archive-column', true, card(FILE)], 'ops delete: "## Archive" is deleted by its name');
  }
  // A file that starts with a column heading: a new column first gives no blank line at the
  // top.
  {
    const without = '## Backlog\n\n### One\ntext\n- **Id:** k:1\n';
    const r = addColumn(parsePlan(without), without, { name: 'Inbox', before: 'backlog' });
    eq(r.ok ? r.out : r, `## Inbox\n\n${without}`, 'ops add: a new column first in a file without a header gives no blank line at the start');
  }

  // RENAME.
  {
    const r = renameColumn(plan(), FILE, 'ready-for-deploy', 'Ready to ship');
    truthy(r.ok, `ops rename: an own column is renamed (${JSON.stringify(r)})`);
    if (r.ok) {
      eq([r.column, r.previousId], [{ id: 'ready-to-ship', name: 'Ready to ship', custom: true }, 'ready-for-deploy'], 'ops rename: the answer has the new and the old id');
      eq(r.out, FILE.replace('## Ready for deploy', '## Ready to ship'), 'ops rename: exactly the heading line is replaced, nothing else');
      eq(state(r.out)[1], ['ready-to-ship', ['Two']], 'ops rename: the cards are under the new id');
      eq(parsePlan(r.out).columns[1].preamble, plan().columns[1].preamble, 'ops rename: the comment below the heading is still there');
    }
    const withName = renameColumn(plan(), FILE, 'Ready for deploy', 'Ready to ship');
    eq(withName.ok && r.ok && withName.out === r.out, true, 'ops rename: the column can be given by name as well as by id');
    // The same id with another text: allowed, and the id stays.
    const sameId = renameColumn(plan(), FILE, 'ready-for-deploy', '🚀 Ready for deploy');
    eq(sameId.ok ? [sameId.column.id, sameId.previousId, sameId.out.includes('\n## 🚀 Ready for deploy\n')] : sameId, ['ready-for-deploy', 'ready-for-deploy', true], 'ops rename: a name with the same id only changes the heading\'s text');
  }
  for (const [id, name, status, del, what] of [
    ['backlog', 'Queue', 400, 'built-in column and cannot be renamed', 'a built-in column'],
    ['done', 'Finished', 400, 'built-in column and cannot be renamed', 'Done'],
    ['ready-for-deploy', 'Done', 400, 'built-in column Done', 'to a built-in name'],
    ['ready-for-deploy', '✅ Done (prod)', 400, 'built-in column Done', 'to a built-in name with an emoji'],
    ['ready-for-deploy', 'Empty own', 409, "'empty-own' already exists", 'to a taken id'],
    ['ready-for-deploy', 'empty-own!', 409, "'empty-own' already exists", 'to another name with a taken id'],
    ['ready-for-deploy', 'Ready for deploy', 409, 'already named', 'to the same name'],
    ['no-such', 'X', 404, "'no-such' does not exist", 'a column that does not exist'],
    ['ready-for-deploy', 'a\nb', 400, 'single line', 'a name with a line break'],
    ['ready-for-deploy', '# X', 400, "without '#'", 'a name with #'],
    ['ready-for-deploy', '', 400, 'empty', 'an empty name'],
    ['ready-for-deploy', undefined, 400, 'string', 'without a name'],
  ] as [string, unknown, number, string, string][]) {
    const r = renameColumn(plan(), FILE, id, name);
    eq([r.ok, !r.ok && r.status, !r.ok && r.error.includes(del)], [false, status, true], `ops rename: ${what} is rejected with ${status} (${!r.ok && r.error})`);
  }

  // DELETE.
  {
    const r = deleteColumn(plan(), FILE, 'Empty own');
    eq(r.ok ? [r.columnId, withoutLine(FILE, '## Empty own').filter(l => l !== ''), card(r.out)] : r, ['empty-own', r.ok ? nonEmpty(r.out) : null, card(FILE)], 'ops delete: an empty own column is deleted, only the heading line goes');
    // A comment, `---` and blank lines below the heading are not text.
    const k = deleteColumn(plan(), FILE, 'only-comment');
    eq(k.ok ? [state(k.out).map(c => c[0]), card(k.out)] : k, [['backlog', 'ready-for-deploy', 'empty-own', 'notes', 'done'], card(FILE)], 'ops delete: a column with only a comment and --- below the heading can be deleted');
  }
  for (const [id, status, del, what] of [
    ['ready-for-deploy', 409, 'column-has-cards', 'a column with cards'],
    ['notes', 409, 'Free prose that looks empty on the board.', 'a column with text below the heading'],
    ['backlog', 400, 'column-protected', 'Backlog'],
    ['doing', 400, 'column-protected', 'Doing, also when it is missing in the file'],
    ['done', 400, 'column-protected', 'Done'],
    ['waiting', 404, "'waiting'", 'an optional column that is missing'],
    ['no-such', 404, "'no-such'", 'an own column that is missing'],
  ] as [string, number, string, string][]) {
    const r = deleteColumn(plan(), FILE, id);
    eq([r.ok, !r.ok && r.status, !r.ok && (r.code === del || r.error.includes(del))], [false, status, true], `ops delete: ${what} is rejected with ${status} (${!r.ok && r.error})`);
  }
  {
    // The error for text below the heading points out the line in the file.
    const r = deleteColumn(plan(), FILE, 'notes');
    const lineNo = FILE.split('\n').indexOf('Free prose that looks empty on the board.') + 1;
    truthy(!r.ok && r.error.includes(`line ${lineNo}:`), `ops delete: the error names the line with the text (${!r.ok && r.error})`);
    // An optional built-in column with text is protected too.
    const withText = '# P\n\n## Backlog\n\n## Waiting\n\nWaiting for word from the printer.\n\n## Done\n';
    const w = deleteColumn(parsePlan(withText), withText, 'waiting');
    eq([w.ok, !w.ok && w.status, !w.ok && w.error.includes('Waiting for word')], [false, 409, true], 'ops delete: an optional built-in column with text below the heading is not deleted');
    // CONTROL: without the text it can be deleted, also with the old id.
    const withoutText = '# P\n\n## Backlog\n\n## Waiting\n\n## Done\n';
    const w2 = deleteColumn(parsePlan(withoutText), withoutText, 'pausat');
    eq(w2.ok ? w2.out : w2, '# P\n\n## Backlog\n\n## Done\n', 'ops delete: CONTROL an empty Waiting is deleted, also with the old id');
    // The last and the first column.
    const last = deleteColumn(parsePlan('# P\n\n## Backlog\n\n## Own\n'), '# P\n\n## Backlog\n\n## Own\n', 'own');
    eq(last.ok ? last.out : last, '# P\n\n## Backlog\n', 'ops delete: the last column in the file');
    const first = deleteColumn(parsePlan('## Own\n\n## Backlog\n\n### K\ntext\n- **Id:** k:1\n'), '## Own\n\n## Backlog\n\n### K\ntext\n- **Id:** k:1\n', 'own');
    eq(first.ok ? first.out : first, '## Backlog\n\n### K\ntext\n- **Id:** k:1\n', 'ops delete: the first column in a file without a header');
  }
  // What counts as text below a heading.
  eq([null, '', '\n\n', '<!-- a -->\n---\n', '<!--\nseveral\nlines\n-->\n', 'text', '\n- item\n', '<!-- a -->\ntext after\n', '##### deep\n'].map(p => firstTextLine(p)?.line ?? null),
    [null, null, null, null, null, 'text', '- item', 'text after', '##### deep'], 'ops delete: blank lines, --- and comments are not text; everything else is');
  // Text that shares its line with a comment is text, and so is a field line without a card.
  eq(['<!-- a --> important text\n', 'before <!-- a\nb -->\n', '<!-- a\nb --> after\n', '- **Type:** bug\n', '- **Files:** a.ts\n', '<!-- a --> <!-- b -->\n'].map(p => firstTextLine(p)?.line ?? null),
    ['<!-- a --> important text', 'before <!-- a', 'b --> after', '- **Type:** bug', '- **Files:** a.ts', null], 'ops delete: text on the same line as a comment, and field lines, are text');

  // The check before writing stops every result where a card changed.
  {
    const before = plan();
    const ids = before.columns.map(c => c.id);
    const { checkResult } = opsTesting;
    eq(checkResult(before, FILE, ids), null, 'ops check: CONTROL an unchanged text passes');
    const cases: [string, string, string[]][] = [
      ['a card changed column', FILE.replace('### Two\ntext two\n- **Id:** k:2\n\n', '').replace('## Empty own\n', '## Empty own\n\n### Two\ntext two\n- **Id:** k:2\n'), ids],
      ['a card disappeared', FILE.replace('### Two\ntext two\n- **Id:** k:2\n\n', ''), ids],
      ['a card\'s text changed', FILE.replace('text two', 'text 2'), ids],
      ['a card was duplicated', FILE.replace('## Empty own\n', '## Empty own\n\n### Three\ntext three\n- **Completed:** 2026-01-03\n- **Id:** k:3\n'), ids],
      ['the columns changed order', FILE, [...ids].reverse()],
      ['a column is missing', FILE.replace('## Empty own\n\n', ''), ids],
      ['the text below a heading disappeared', FILE.replace('Free prose that looks empty on the board.\n', ''), ids],
      ['the comment below a heading disappeared', FILE.replace('<!-- waiting for the printer -->\n', ''), ids],
      ['the header changed', FILE.replace('Intro.', 'Other.'), ids],
      ['the result cannot be read', FILE.replace('## Empty own', '## Ready for deploy!'), ids],
    ];
    for (const [what, out, expected] of cases) truthy(checkResult(before, out, expected) !== null, `ops check: ${what} is stopped`);
    // A rename: the cards must be under the NEW id.
    const renamed = FILE.replace('## Ready for deploy', '## Ready to ship');
    const newIds = ids.map(i => (i === 'ready-for-deploy' ? 'ready-to-ship' : i));
    eq(checkResult(before, renamed, newIds, { from: 'ready-for-deploy', to: 'ready-to-ship' }), null, 'ops check: CONTROL a real rename passes');
    truthy(checkResult(before, renamed.replace('text two', 'text 2'), newIds, { from: 'ready-for-deploy', to: 'ready-to-ship' }) !== null, 'ops check: a changed card in the renamed column is stopped');
  }

  // A handwritten card whose text is Markdown: a `###` with only a bullet list is a card,
  // without an Id its id comes from the column, and the comparison counts every line of the
  // text, also the ones that only `markdown` has and not `description`.
  {
    const before = '## Ready\n\n### List\n- [ ] one\n- [x] two\n\n```js\nconst x = 1;\n```\n\n## Other\n';
    const card = (text: string) => parsePlan(text).columns[0].cards[0];
    eq([card(before).isHeader, card(before).id, card(before).markdown], [false, 'ready:legacy:0:list', '- [ ] one\n- [x] two\n\n```js\nconst x = 1;\n```'],
      'ops markdown: CONTROL the card is a card with a derived id and the raw text as markdown');
    const r = renameColumn(parsePlan(before), before, 'ready', 'Finished');
    eq(r.ok ? r.out : r, before.replace('## Ready', '## Finished'), 'ops markdown: the rename goes through and only replaces the heading line');
    const { checkResult } = opsTesting;
    const right = before.replace('## Ready', '## Finished');
    eq(checkResult(parsePlan(before), right, ['finished', 'other'], { from: 'ready', to: 'finished' }), null, 'ops markdown: CONTROL the right result passes');
    for (const [what, out] of [['a checkbox', right.replace('- [x] two', '- [ ] two')], ['a line in the code block', right.replace('const x = 1;', 'const x = 2;')], ['a removed line', right.replace('- [ ] one\n', '')]]) {
      truthy(checkResult(parsePlan(before), out, ['finished', 'other'], { from: 'ready', to: 'finished' }) !== null, `ops markdown: ${what} that changed in the Markdown text is stopped`);
    }
  }

  // A card without Added and Id has an id made from the column's: it changes with the rename,
  // and the card is compared by place, title and text.
  {
    const before = '## Ready\n\n### Handwritten\ntext\n\n### Handwritten\nother text\n\n### With date\ntext\n- **Added:** 2026-08-01\n\n### With id\ntext\n- **Id:** ready:legacy:0:x\n\n### Heading\n\n## Other\n\n### Handwritten\ntext\n';
    const idn = (text: string) => parsePlan(text).columns.map(c => c.cards.map(k => k.id));
    eq(idn(before)[0].slice(0, 2), ['ready:legacy:0:handwritten', 'ready:legacy:1:handwritten'], 'ops derived id: CONTROL the ids contain the column\'s id');
    const r = renameColumn(parsePlan(before), before, 'ready', 'Finished');
    eq(r.ok ? r.out : r, before.replace('## Ready', '## Finished'), 'ops derived id: the rename goes through and only replaces the heading line');
    const after = idn(before.replace('## Ready', '## Finished'));
    eq([after[0].slice(0, 2), after[0].slice(2), after[1]], [['finished:legacy:0:handwritten', 'finished:legacy:1:handwritten'], idn(before)[0].slice(2), idn(before)[1]],
      'ops derived id: only the cards whose id comes from the column change id');
    eq(after.flat().filter(id => idn(before)[0].slice(0, 2).includes(id)), [], 'ops derived id: no card has one of the old ids afterwards');

    const { checkResult } = opsTesting;
    const right = before.replace('## Ready', '## Finished');
    const swap = { from: 'ready', to: 'finished' };
    eq(checkResult(parsePlan(before), right, ['finished', 'other'], swap), null, 'ops derived id: CONTROL the right result passes');
    for (const [what, out] of [
      ['the cards changed places', right.replace('### Handwritten\ntext\n\n### Handwritten\nother text', '### Handwritten\nother text\n\n### Handwritten\ntext')],
      ['the card\'s text changed', right.replace('other text', 'new text')],
      ['the card\'s title changed', right.replace('### Handwritten\nother', '### Other title\nother')],
    ]) truthy(out !== right && checkResult(parsePlan(before), out, ['finished', 'other'], swap) !== null, `ops derived id: ${what} is stopped`);
    // Cards with a real id are still compared by it in the same column. The text is the same,
    // so only the id can fail.
    const newId = parsePlan(before);
    newId.columns[0].cards[3].id = 'another';
    truthy(checkResult(newId, right, ['finished', 'other'], swap) !== null, 'ops derived id: a card with an id of its own is compared by the id');
    const newDate = parsePlan(before);
    newDate.columns[0].cards[2].id = 'another';
    truthy(checkResult(newDate, right, ['finished', 'other'], swap) !== null, 'ops derived id: a card with Added is compared by the id');
    const newHeading = parsePlan(before);
    eq(newHeading.columns[0].cards[4].isHeader, true, 'ops derived id: CONTROL the heading is a heading');
    newHeading.columns[0].cards[4].id = 'h:other';
    truthy(checkResult(newHeading, right, ['finished', 'other'], swap) !== null, 'ops derived id: a heading is compared by the id');
    // In a column that is not renamed a derived id is compared too.
    const other = parsePlan(before);
    other.columns[1].cards[0].id = 'another';
    truthy(checkResult(other, right, ['finished', 'other'], swap) !== null, 'ops derived id: in a column that is not renamed the id is compared');
  }

  // Random files: every operation that goes through leaves the cards alone, and only the
  // heading line comes or goes.
  {
    const random = prng(424242);
    const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
    const NAME = ['Backlog', 'Doing', 'Review', 'Done', 'Waiting', 'Later', 'Discovery', 'Ready for deploy', 'Klar för test', '🎯 Mål', 'QA / Test', '準備完了', '🚀', 'Sprint 12', 'Idéer'];
    const UNDER = ['', '', '<!-- comment -->', '---', 'Free prose.', '- an item'];
    const error: string[] = [];
    const outcome = { add: 0, rename: 0, delete: 0, refused: 0 };
    for (let n = 0; n < 600; n++) {
      const lines: string[] = random() < 0.6 ? ['# P', ''] : [];
      const taken = new Set<string>();
      let nr = 0;
      for (let k = 1 + Math.floor(random() * 5); k > 0; k--) {
        const name = pick(NAME);
        const id = normalizeColumnId(name);
        if (taken.has(id)) continue;
        taken.add(id);
        lines.push(`## ${name}`);
        for (let i = Math.floor(random() * 3); i > 0; i--) lines.push(pick(UNDER));
        for (let i = Math.floor(random() * 3); i > 0; i--) { lines.push(`### Card ${++nr}`, 'text', `- **Id:** s:${n}:${nr}`); if (random() < 0.5) lines.push(''); }
      }
      const text = around(`${lines.join('\n')}\n`);
      const before = parsePlan(text);
      const what = pick(['add', 'add', 'rename', 'delete', 'delete'] as const);
      const target = pick(before.columns);
      const r = what === 'add' ? addColumn(before, text, random() < 0.5 ? { name: pick(NAME) } : { name: pick(NAME), before: pick(before.columns).id })
        : what === 'rename' ? renameColumn(before, text, target.id, pick([...NAME, 'New name', 'Other (2)']))
          : deleteColumn(before, text, target.id);
      if (!r.ok) {
        if (r.status === 500) error.push(`file ${n}: ${what} gave 500: ${r.error}\n${text}`);
        outcome.refused++;
        continue;
      }
      outcome[what]++;
      if (JSON.stringify(card(r.out).map(k => k.slice(k.indexOf('|')))) !== JSON.stringify(card(text).map(k => k.slice(k.indexOf('|'))))) error.push(`file ${n}: ${what} changed a card\n${text}\n→\n${r.out}`);
      const a = nonEmpty(text), b = nonEmpty(r.out);
      if (what === 'add' && (b.length !== a.length + 1 || b.filter(l => !a.includes(l)).length > 1)) error.push(`file ${n}: add changed more than one line`);
      if (what === 'rename' && (b.length !== a.length || a.filter((l, i) => l !== b[i]).length !== 1)) error.push(`file ${n}: rename changed something else than one line`);
      if (what === 'delete') {
        const gone = [...a]; for (const l of b) { const i = gone.indexOf(l); if (i >= 0) gone.splice(i, 1); }
        if (gone.some(l => l !== target.headingLine && l !== '---' && !l.startsWith('<!--'))) error.push(`file ${n}: delete removed text: ${JSON.stringify(gone)}`);
        if (target.cards.length > 0) error.push(`file ${n}: delete removed a column with cards`);
      }
      if (around(r.out) !== r.out) error.push(`file ${n}: the result of ${what} does not make a byte-exact round trip`);
    }
    eq(error.slice(0, 3), [], 'ops random: every operation that goes through leaves the cards alone and only changes the heading line');
    truthy(outcome.add > 50 && outcome.rename > 20 && outcome.delete > 20 && outcome.refused > 50, `ops random: CONTROL all three operations both ran and were refused (${JSON.stringify(outcome)})`);
  }
}

// ── 12. The ids in the UI state follow a rename ──
{
  const base = {
    hiddenProjects: ['X'], projectOrder: ['P', 'Q'], doneKeep: 20,
    hiddenCols: { P: ['later', 'ready-for-deploy'], Q: ['ready-for-deploy'] },
    collapsedCols: { P: ['ready-for-deploy', 'waiting'], Q: [] },
  };
  const copy = JSON.parse(JSON.stringify(base));
  const out = renameColumnInState(base, 'P', 'ready-for-deploy', 'ready-to-ship');
  eq(out, { ...base, hiddenCols: { P: ['later', 'ready-to-ship'], Q: ['ready-for-deploy'] }, collapsedCols: { P: ['ready-to-ship', 'waiting'], Q: [] } },
    'ui-state: the project\'s hidden and collapsed columns change id, other projects and keys are untouched');
  eq(base, copy, 'ui-state: the input is not mutated');
  // Nothing to change: the same object comes back, so nothing is saved.
  eq([renameColumnInState(base, 'P', 'no-such', 'x') === base, renameColumnInState(base, 'Unknown', 'later', 'x') === base, renameColumnInState(base, 'P', 'later', 'later') === base], [true, true, true],
    'ui-state: without a match, for an unknown project and for the same id the same object is returned');
  // The new id is already there, a key left over: one entry, not two.
  eq(renameColumnInState({ ...base, hiddenCols: { P: ['a', 'b', 'c'] } }, 'P', 'a', 'c').hiddenCols.P, ['c', 'b'], 'ui-state: an id that is already in the list is not duplicated');

  // Deletion: the id is removed from both of the project's lists.
  eq(removeColumnFromState(base, 'P', 'ready-for-deploy'), { ...base, hiddenCols: { P: ['later'], Q: ['ready-for-deploy'] }, collapsedCols: { P: ['waiting'], Q: [] } },
    'ui-state: a deleted column is removed from the project\'s lists, other projects are untouched');
  eq([base, removeColumnFromState(base, 'P', 'no-such') === base, removeColumnFromState(base, 'Unknown', 'later') === base], [copy, true, true], 'ui-state: a deletion without a match gives the same object, and the input is not mutated');

  // The state that a board reads has the change, and so has the file.
  const folder = mkdtempSync(join(tmpdir(), 'wahss-column-ui-'));
  try {
    const file = join(folder, 'ui-state.json');
    loadUiState(file);
    applyUiPatch(base, file);
    const columns = () => [getUiState(), JSON.parse(readFileSync(file, 'utf8'))].map(s => [s.hiddenCols.P, s.collapsedCols.P]);
    renameColumnInUiState('P', 'ready-for-deploy', 'ready-to-ship', file);
    eq(columns(), Array(2).fill([['later', 'ready-to-ship'], ['ready-to-ship', 'waiting']]), 'ui-state: a rename is in the state and in the file');
    removeColumnFromUiState('P', 'ready-to-ship', file);
    eq(columns(), Array(2).fill([['later'], ['waiting']]), 'ui-state: a deletion is in the state and in the file');
    eq(JSON.parse(readFileSync(file, 'utf8')).hiddenCols.P, ['later'], 'ui-state: and the state is saved');
    rmSync(file);
    removeColumnFromUiState('P', 'no-such', file);
    eq(existsSync(file), false, 'ui-state: without a change nothing is saved');
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

console.log(`\ncolumn-heading-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
