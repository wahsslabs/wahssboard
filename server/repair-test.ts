// The repair gives cards without an id one, so that editing a plan by hand is always possible.
//
// 1. THE CORE (`server/repair-ids.ts`), a pure function on a handwritten file: cards and
// headings without an Id, an empty Id line, a malformed Id, a duplicate Id, a comment and
// CRLF. Every card must get exactly one unique Id, everything else must be byte-exact, and a
// second run must change nothing.
// 2. THE SERVER (`/api/repair/:project`) and `wahss repair`: the default is a dry run that
// writes nothing; writing needs `write: true` and an mtime; a locked card gives 423 and a
// changed file 409, with nothing written; the lines in the card history follow the card to its
// new id.
//
// Every card is recognised by a marker in its body, never by its title, which is what collides
// and what is renamed.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlan, ensureMetadataInRaw, ID_KEY } from './parser.ts';
import { repairPlanText } from './repair-ids.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(__dirname, 'index.ts');
const WAHSS_BIN = resolve(__dirname, '..', 'bin', 'wahss');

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORIGINAL_ID = '11111111-1111-4111-8111-111111111111';
const ID_LINE_RE = /^\s*-\s+\*\*Id:\*\*/;

// A handwritten file. The marker `m-<name>` in each body is the test's identity. The heading
// has no body, or it would be a card, and is recognised by its title, which no test changes.
const HAND = [
  '# Repair – Plan',
  '<!-- Handwritten comment that must stay untouched. -->',
  '',
  '---',
  '',
  '## 📋 Backlog',
  '',
  '### Handwritten without Id',
  'm-missing',
  '- **Added:** 2026-08-01',
  '',
  '### Handwritten heading',
  '',
  '### Empty Id line',
  'm-empty',
  '- **Added:** 2026-08-02',
  '- **Id:**',
  '',
  '### Malformed Id',
  'm-malformed',
  '- **Id:** 3f2a1b4c-12',
  '',
  '### Originalet',
  'm-original',
  '- **Id:** ' + ORIGINAL_ID,
  '',
  '<!-- - **Id:** an Id line in a comment is no Id line -->',
  '### The copy',
  'm-copy',
  '- **Id:** ' + ORIGINAL_ID,
  '',
  '### Frozen card',
  'm-frozen',
  '- **Added:** 2026-08-01',
  '- **Id:** 2026-08-01:frozen-card',
  '',
  '### Unknown type',
  'm-type',
  '- **Type:** fix',
  '- **Id:** 2026-08-03:unknown-type',
  '',
  '## No column',
  '',
  '## 🚀 Doing',
  '',
  '#### Subcard without Id',
  'm-under',
  '',
  '## 👀 Review',
  '',
  '## ✅ Done',
  '',
].join('\n');

const HEALTHY = [
  '# Healthy – Plan', '', '## 📋 Backlog', '',
  '### A card', 'm-frisk', '- **Id:** 2026-08-01:a-card', '',
  '### A heading', '- **Id:** h:a-heading', '',
  '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
].join('\n');

const cardsOf = (text) => parsePlan(text).columns.flatMap(c => c.cards.map(card => ({ ...card, col: c.id })));
const byMarker = (text, m) => cardsOf(text).find(c => (c.rawDescription || '').includes(`m-${m}`));
const heading = (text) => cardsOf(text).find(c => c.title === 'Handwritten heading');
const idLineCount = (raw) => raw.split('\n').filter(l => ID_LINE_RE.test(l)).length;
// The file without its Id lines, which must be byte-exact.
const withoutIdLines = (text) => text.split('\n').filter(l => !ID_LINE_RE.test(l)).join('\n');

// ── 1. The core ──
{
  const r = repairPlanText(HAND);
  eq(r.ok, true, 'core: a handwritten file can be repaired');
  const byKind = Object.fromEntries(r.changes.map(c => [c.title, c.kind]));
  eq(byKind, {
    'Handwritten without Id': 'missing',
    'Handwritten heading': 'missing',
    'Empty Id line': 'empty',
    'Malformed Id': 'malformed',
    'The copy': 'duplicate',
    'Subcard without Id': 'missing',
  }, 'core: exactly the broken cards are reported, with the right kind');
  eq(r.changes.find(c => c.title === 'Handwritten heading')?.isHeader, true, 'core: the heading is reported as a heading');
  // The old id in the report is the one that finds the card TODAY: the card history is
  // translated with it.
  eq(r.changes.find(c => c.title === 'Handwritten without Id')?.oldId, '2026-08-01:handwritten-without-id',
    'core: oldId is the card\'s current derived id');
  eq(r.changes.find(c => c.title === 'The copy')?.oldId, byMarker(HAND, 'copy').id,
    'core: oldId of the duplicate is its current temporary id');

  const out = r.out;
  const after = cardsOf(out);
  eq(after.length, cardsOf(HAND).length, 'core: as many cards afterwards');
  for (const c of after) {
    eq(idLineCount(c.raw), 1, `core: "${c.title}" has exactly one Id line`);
    eq(c.id, c.metadata[ID_KEY], `core: "${c.title}" is found by its stored Id`);
  }
  eq(new Set(after.map(c => c.id)).size, after.length, 'core: every id is unique');
  for (const ch of r.changes) {
    truthy(UUID_RE.test(ch.newId), `core: "${ch.title}" gets a new UUID (${ch.newId})`);
    truthy(ch.newId !== ch.oldId, `core: "${ch.title}" does not get its derived id`);
  }
  eq(byMarker(out, 'original').id, ORIGINAL_ID, 'core: the first card with a duplicate Id keeps it');
  truthy(byMarker(out, 'copy').id !== ORIGINAL_ID, 'core: the second one gets a new id');
  eq(byMarker(out, 'frozen').id, '2026-08-01:frozen-card', 'core: a stored id of the old form is healthy');
  eq(byMarker(out, 'type').id, '2026-08-03:unknown-type', 'core: a healthy Id in a card with a structure problem is not touched');
  eq(heading(out)?.isHeader, true, 'core: the heading is still a heading');
  eq(byMarker(out, 'under')?.col, 'doing', 'core: the #### card is still in its column');

  // Byte-exact except for the Id lines, which are only added or replaced.
  eq(withoutIdLines(out), withoutIdLines(HAND), 'core: everything except Id lines is byte-exact');
  eq(idLineCount(out), idLineCount(HAND) + 3, 'core: three Id lines added (missing); the empty, malformed and duplicate ones replaced in place');
  truthy(out.includes('<!-- Handwritten comment that must stay untouched. -->'), 'core: the comment is still there');
  truthy(out.includes('<!-- - **Id:** an Id line in a comment is no Id line -->'), 'core: the Id line in the comment is untouched');

  // The second run has nothing to do.
  const other = repairPlanText(out);
  eq(other.changes.length, 0, 'core: the second run finds nothing to repair');
  eq(other.out, out, 'core: the second run changes nothing');

  // The structure check reports but writes nothing.
  truthy(r.structure.some((s: any) => s.title === 'Unknown type' && s.warnings.some(w => w.includes('"fix"'))),
    'core: the structure check reports the parser\'s warning about an invalid value');
  // `## No column` is an ordinary heading, so it is a column of one's own and gives no
  // report.
  eq(parsePlan(out).columns.map(c => c.id).includes('no-column'), true, 'core: "## No column" is read as a column of one\'s own');
  eq(r.structure.filter((s: any) => /^(unknown-heading|column-in-)/.test(s.kind)), [], 'core: an ordinary column heading of one\'s own gives no structure report');
  truthy(out.includes('- **Type:** fix') && out.includes('## No column'), 'core: the structure problems are left unchanged');
}

// The same file with CRLF. The dry run reports the same, and the result is LF, as from every
// write by the server.
{
  const crlf = HAND.replace(/\n/g, '\r\n');
  const r = repairPlanText(crlf);
  eq(r.ok, true, 'core CRLF: can be repaired');
  eq(r.crlf, true, 'core CRLF: reports that the line endings are normalised');
  eq(r.changes.length, 6, 'core CRLF: the same six repairs');
  truthy(!r.out.includes('\r'), 'core CRLF: the result is LF');
  eq(withoutIdLines(r.out), withoutIdLines(HAND), 'core CRLF: everything except Id lines and line endings byte-exact');
}

// A healthy file: no changes.
{
  const r = repairPlanText(HEALTHY);
  eq(r.changes.length, 0, 'core: a healthy file gives no repairs');
  eq(r.out, HEALTHY, 'core: a healthy file does not change');
}

// A healthy CRLF file is not written, so it must not be reported as changed either.
{
  const crlf = HEALTHY.replace(/\n/g, '\r\n');
  const r = repairPlanText(crlf);
  eq(r.changes.length, 0, 'core: a healthy CRLF file gives no repairs');
  eq(r.out, crlf, 'core: a healthy CRLF file does not change (the line endings are untouched)');
}

// ── Field lines with Swedish names ──
// The parser turns `- **Tillagd:**` and `- **Värde:** hög` into English lines, so the result
// of a repair is English, and check (d) must accept EXACTLY that: the translation of the
// original line and nothing else. `wahss repair --write` is the way to change the language of
// a file, also when no Id needs a repair.
//
// SWEDISH_FILE and ENGLISH_FILE are the same file written twice by hand, not one made from the other.
const SWEDISH_FILE = [
  '# Swedish – Plan', '', '- **Typ:** text in the header, no card', '', '## Backlog', '',
  '### Card with id', 'm-medid', '- **Värde:** hög', '- **Storlek:** M', '- **Typ:** bug', '- **Tilldelad:** människa',
  '- **Tillagd:** 2026-08-01', '- **Planerad:** 2026-09-01', '- **Id:** 2026-08-01:card-with-id', '',
  '### Card without id', 'm-withoutid', '- **Värde:** Hög', '- **Tillagd:** 2026-08-02', '',
  '### Commented out', 'm-comment', '<!--', '- **Typ:** story', '-->', '- **Typ:** task', '* **Typ:** bug', '- **Prioritet:** medel', '- **Id:** 2026-08-03:commented-out', '',
  '## Doing', '',
  '### Ongoing', 'm-ongoing', '- **Tillagd:** 2026-08-04', '- **Startad:** 2026-08-05', '- **Id:** 2026-08-04:ongoing', '',
  '## Review', '', '## Done', '',
  '### Finished', 'm-finished', '- **Tillagd:** 2026-08-06', '- **Klar:** 2026-08-07', '- **Id:** 2026-08-06:finished', '',
].join('\n');
const ENGLISH_FILE = [
  '# Swedish – Plan', '', '- **Typ:** text in the header, no card', '', '## Backlog', '',
  '### Card with id', 'm-medid', '- **Value:** high', '- **Size:** M', '- **Type:** bug', '- **Assigned:** human',
  '- **Added:** 2026-08-01', '- **Planned:** 2026-09-01', '- **Id:** 2026-08-01:card-with-id', '',
  '### Card without id', 'm-withoutid', '- **Value:** Hög', '- **Added:** 2026-08-02', '',
  '### Commented out', 'm-comment', '<!--', '- **Typ:** story', '-->', '- **Type:** task', '* **Typ:** bug', '- **Prioritet:** medel', '- **Id:** 2026-08-03:commented-out', '',
  '## Doing', '',
  '### Ongoing', 'm-ongoing', '- **Added:** 2026-08-04', '- **Started:** 2026-08-05', '- **Id:** 2026-08-04:ongoing', '',
  '## Review', '', '## Done', '',
  '### Finished', 'm-finished', '- **Added:** 2026-08-06', '- **Completed:** 2026-08-07', '- **Id:** 2026-08-06:finished', '',
].join('\n');
// The number of lines that differ between the two files, which the dry run must report.
const SWEDISH_LINES = SWEDISH_FILE.split('\n').filter((line, i) => line !== ENGLISH_FILE.split('\n')[i]).length;
// The same file without the card that lacks an Id: nothing to repair, only the language.
const withoutTheCard = (t) => t.replace(/### Card without id\n[\s\S]*?\n\n/, '');
const SWEDISH_HEALTHY = withoutTheCard(SWEDISH_FILE);
const ENGLISH_HEALTHY = withoutTheCard(ENGLISH_FILE);
{
  truthy(SWEDISH_LINES === 13 && SWEDISH_HEALTHY !== SWEDISH_FILE && !SWEDISH_HEALTHY.includes('Card without id'), 'fields: CONTROL the fixtures differ in thirteen lines, and the healthy one lacks the card without an Id');

  // Ids and language in one run.
  const r = repairPlanText(SWEDISH_FILE);
  eq([r.ok, r.errors], [true, []], 'fields: a file with Swedish field lines can be repaired');
  eq(r.changes.map(c => [c.title, c.kind]), [['Card without id', 'missing']], 'fields: the card without an Id is reported');
  eq(r.fieldLines, SWEDISH_LINES, 'fields: the dry run says how many field lines will be written in English');
  eq(withoutIdLines(r.out), withoutIdLines(ENGLISH_FILE), 'fields: the result is the English file, line by line, except for the Id lines');
  eq(idLineCount(r.out), idLineCount(SWEDISH_FILE) + 1, 'fields: exactly one Id line was added');
  eq(r.lockIds.length, cardsOf(SWEDISH_FILE).length, 'fields: every card is checked for locks when field lines are translated');

  // Only the language: no Id to repair, and the file must still be written.
  const f = repairPlanText(SWEDISH_HEALTHY);
  eq([f.ok, f.changes.length, f.fieldLines], [true, 0, SWEDISH_LINES - 2], 'fields: a file without Ids to repair reports the field lines');
  eq(f.out, ENGLISH_HEALTHY, 'fields: the result is the English file byte for byte');
  // The second run has nothing to do.
  const again = repairPlanText(f.out);
  eq([again.ok, again.changes.length, again.fieldLines, again.out === f.out, again.lockIds], [true, 0, 0, true, []], 'fields: the second run reports zero and changes nothing');
  // CONTROL: with Ids to repair in an English file, only the repaired cards are checked for
  // locks.
  const e = repairPlanText(ENGLISH_FILE);
  eq([e.fieldLines, e.lockIds], [0, ['2026-08-02:card-without-id']], 'fields: CONTROL without Swedish field lines only the repaired card is checked for locks');

  // CRLF and Swedish in one file.
  const crlf = repairPlanText(SWEDISH_HEALTHY.replace(/\n/g, '\r\n'));
  eq([crlf.ok, crlf.crlf, crlf.fieldLines, crlf.out === ENGLISH_HEALTHY], [true, true, SWEDISH_LINES - 2, true], 'fields: a CRLF file with Swedish field lines is written as LF and English');

  // Check (d) only accepts the translation of a line. Each of these changes a line in a way
  // that is NOT its translation.
  const error = (setId) => repairPlanText(SWEDISH_FILE, { setId });
  const withId = (raw, id) => ensureMetadataInRaw(raw, ID_KEY, id);
  for (const [what, setId] of [
    ['a changed date in a field line', (raw, id) => withId(raw, id).replace('2026-08-02', '2026-08-09')],
    ['a field line with the wrong English name', (raw, id) => withId(raw, id).replace('- **Added:**', '- **Planned:**')],
    ['a value translated although it is not exact', (raw, id) => withId(raw, id).replace('- **Value:** Hög', '- **Value:** high')],
    ['a removed field line', (raw, id) => withId(raw, id).replace('- **Value:** Hög\n', '')],
    ['an added line', (raw, id) => withId(raw, id).replace('m-withoutid', 'm-withoutid\nsmuggle')],
  ] as [string, (raw: string, id: string) => string][]) {
    const r2 = error(setId);
    eq([r2.ok, r2.errors.some(x => /more than the Id lines/.test(x))], [false, true], `fields (d): ${what} is stopped by the check of the differences`);
  }
  // A line added LAST in the file: the result starts like the original, line by line, and only
  // the number of lines gives it away. The card without an Id is last in the file.
  {
    const last = `${ENGLISH_FILE}### Last without id\nm-last\n`;
    eq(repairPlanText(last).ok, true, 'fields (d): CONTROL the file with a card without an Id last can be repaired');
    const r3 = repairPlanText(last, { setId: (raw, id) => (raw.includes('m-last') ? `${ensureMetadataInRaw(raw, ID_KEY, id)}\nsmuggle` : ensureMetadataInRaw(raw, ID_KEY, id)) });
    eq([r3.ok, r3.errors.some(x => /number of lines/.test(x))], [false, true], 'fields (d): a line added last in the file is stopped by the number of lines');
  }
}

// A file that starts with a column heading gets no blank line before it, and its field lines
// are counted like in any other file.
{
  const fromHeading = (t) => t.slice(t.indexOf('## Backlog'));
  truthy(fromHeading(SWEDISH_HEALTHY).startsWith('## Backlog\n'), 'no header: CONTROL the fixture starts with the column heading');
  const f = repairPlanText(fromHeading(SWEDISH_HEALTHY));
  eq([f.ok, f.errors, f.changes.length, f.fieldLines], [true, [], 0, SWEDISH_LINES - 2], 'no header: the field lines are counted also when the file starts with a column heading');
  eq(f.out, fromHeading(ENGLISH_HEALTHY), 'no header: the result is the English file, without a blank line at the start');
  const again = repairPlanText(f.out);
  eq([again.ok, again.fieldLines, again.out === f.out], [true, 0, true], 'no header: the second run has nothing to do');
  // The same file with a card without an Id: both are repaired in one run.
  const i = repairPlanText(fromHeading(SWEDISH_FILE));
  eq([i.ok, i.errors, i.changes.map(c => c.title), i.fieldLines], [true, [], ['Card without id'], SWEDISH_LINES], 'no header: Id and language are repaired in one run');
  eq(withoutIdLines(i.out), withoutIdLines(fromHeading(ENGLISH_FILE)), 'no header: repairing the Id changes nothing else');
  // An English file with every Id is healthy and is not written.
  const e = repairPlanText(fromHeading(ENGLISH_HEALTHY));
  eq([e.ok, e.fieldLines, e.out === fromHeading(ENGLISH_HEALTHY)], [true, 0, true], 'no header: a healthy English file is untouched');
  // A blank line anywhere is a difference that the check stops.
  const extra = repairPlanText(fromHeading(SWEDISH_FILE), { setId: (raw, id) => ensureMetadataInRaw(raw, ID_KEY, id).replace('m-withoutid', 'm-withoutid\n') });
  eq([extra.ok, extra.errors.some(x => /number of lines/.test(x))], [false, true], 'no header: a blank line somewhere else is stopped');
}

// A column heading where a Markdown reader sees none: the parser does not skip comments and
// code blocks, so the line IS a column, and the report says so.
{
  const lines = [
    '# P', '',
    '## Backlog', '',
    '### Card', 'text', '- **Id:** k:1', '',
    '<!--', '## Old', '-->', '',
    '```', '## Example', '```', '',
    '~~~', '## Tilde', '~~~', '',
    '## Ordinary', '',
  ];
  const text = lines.join('\n');
  const r = repairPlanText(text);
  eq(parsePlan(text).columns.map(c => c.id), ['backlog', 'old', 'example', 'tilde', 'ordinary'], 'report: CONTROL all five headings are read as columns');
  eq(r.structure.filter((s: any) => s.lineNo).map((s: any) => [s.kind, s.line, s.lineNo]), [
    ['column-in-comment', '## Old', lines.indexOf('## Old') + 1],
    ['column-in-code-block', '## Example', lines.indexOf('## Example') + 1],
    ['column-in-code-block', '## Tilde', lines.indexOf('## Tilde') + 1],
  ], 'report: a column heading in a comment or a code block is reported with its line, the ordinary ones are not');
  eq([r.ok, r.out === text, r.changes.length], [true, true, 0], 'report: the report writes nothing');
  // A closed code block and a closed comment do not hide what comes after.
  eq(r.structure.some((s: any) => s.line === '## Ordinary'), false, 'report: a heading after a closed block is not reported');
  // A column heading in a comment BEFORE the first ordinary column is reported too.
  const early = repairPlanText(['<!--', '## First', '-->', '## Backlog', ''].join('\n'));
  eq(early.structure.map((s: any) => [s.kind, s.lineNo]), [['column-in-comment', 2]], 'report: a column heading in a comment at the top of the file is reported');
}

// A file without a line break at the end: writing adds it, and nothing else.
{
  const withoutEnding = (t) => t.replace(/\n+$/, '');
  const f = repairPlanText(withoutEnding(SWEDISH_HEALTHY));
  eq([f.ok, f.errors, f.fieldLines, f.out === `${withoutEnding(ENGLISH_HEALTHY)}\n`], [true, [], SWEDISH_LINES - 2, true],
    'no line break at the end: the file is written in English and gets one');
}

// A difference that the check beforehand does not expect is an ERROR, never "nothing to do".
// No known file gives one, so the serialiser is replaced by one that changes the file.
{
  for (const [what, file] of [['Swedish file', SWEDISH_HEALTHY], ['healthy English file', ENGLISH_HEALTHY], ['file with Ids to repair', HAND]]) {
    const r = repairPlanText(file, { serialize: () => `${file}smuggle\n` });
    eq([r.ok, r.errors.length, r.changes.length, r.fieldLines, r.out === file], [false, 1, 0, 0, true], `the check beforehand: an unexpected difference in a ${what} is an error, and nothing is proposed`);
  }
}

// Spaces count too, and the translation only goes from Swedish to English.
{
  const withId = (raw, id) => ensureMetadataInRaw(raw, ID_KEY, id);
  for (const [what, file, setId, line] of [
    ['a line where only the spaces changed', SWEDISH_FILE, (raw, id) => withId(raw, id).replace('m-withoutid', 'm-withoutid '), '"m-withoutid "'],
    ['an English line that became Swedish', ENGLISH_FILE, (raw, id) => withId(raw, id).replace('- **Added:** 2026-08-02', '- **Tillagd:** 2026-08-02'), '- **Tillagd:** 2026-08-02'],
  ] as [string, string, (raw: string, id: string) => string, string][]) {
    const r = repairPlanText(file, { setId });
    eq([r.ok, r.errors.some(x => /more than the Id lines/.test(x) && x.includes(line))], [false, true], `fields (d): ${what} is stopped by the check of the differences`);
  }
}

// `- **Id :**`, with a space before the colon, is read as the Id line and repaired as one:
// replaced, not given a second one beside it.
{
  const r = repairPlanText(HEALTHY.replace('- **Id:** 2026-08-01:a-card', '- **Id :** cut off'));
  eq([r.ok, r.errors, r.changes.map(c => c.kind)], [true, [], ['malformed']], 'Id with a space before the colon: a malformed Id is repaired');
  eq(r.out, HEALTHY.replace('- **Id:** 2026-08-01:a-card', `- **Id :** ${r.changes[0]?.newId}`), '...on its own line, nothing else changed');
}

// A card with two Id lines is left alone: removing one is more than adding or replacing, and
// which one is the identity would be a guess. The LAST line is empty, so the card would
// otherwise look like "an empty Id line".
{
  const two = HEALTHY.replace('- **Id:** 2026-08-01:a-card', '- **Id:** a:one\n- **Id:**');
  const r = repairPlanText(two);
  eq(r.changes.length, 0, 'core: a card with two Id lines is not repaired');
  eq(r.out, two, '...and the file is untouched');
  truthy(r.structure.some((s: any) => s.warnings && s.warnings.some(w => /2 Id lines/.test(w))), '...but reported by the structure check');
}

// A card that is not repaired must never change id as a side effect. B has two Id lines and so
// is found by its derived id, with the counter's `-2` since A above has the same date and
// title. If A gets a UUID, B moves to `…:fix`. Check (a) must stop that, or B changes id
// silently and its history follows A's translation.
{
  const file = [
    '# Collision – Plan', '', '## 📋 Backlog', '',
    '### Fix', 'm-a', '- **Added:** 2026-01-01', '',
    '### Fix', 'm-b', '- **Added:** 2026-01-01', '- **Id:** x:y', '- **Id:**', '',
    '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
  ].join('\n');
  eq(byMarker(file, 'b').id, '2026-01-01:fix-2', 'core, change of id: before the repair B is found by the counter\'s -2 (the fixture has the collision)');
  const r = repairPlanText(file);
  eq(r.ok, false, 'core, change of id: a repair that moves the id of an untouched card is stopped');
  truthy(r.errors.some(e => e.includes('2026-01-01:fix-2 → 2026-01-01:fix')), 'core, change of id: ...by the check of the ids of untouched cards');
}

// The checks in the core can fail: a broken insertion must give ok:false. Each case below hits
// a check that the others do not see.
{
  const r = repairPlanText(HAND, { setId: (raw) => raw + '\njunk' });
  eq(r.ok, false, 'core: an insertion that changes more than Id lines is stopped by the checks');
  // (d) alone: a comment line changes neither ids, headings nor warnings.
  const d = repairPlanText(HAND, {
    setId: (raw, id) => ensureMetadataInRaw(raw, ID_KEY, id).replace(/\n/, '\n<!-- smuggle -->\n'),
  });
  eq(d.ok, false, 'core (d): an added line that is not an Id line is stopped');
  truthy(d.errors.some(e => /more than the Id lines/.test(e)), 'core (d): ...by the check of the differences');
  // (a) alone: an insertion that sets no id.
  const a = repairPlanText(HAND, { setId: (raw) => raw });
  eq(a.ok, false, 'core (a): an insertion that sets no id is stopped');
  truthy(a.errors.some(e => /not as its new id/.test(e)), 'core (a): ...by the check of the ids');
  // (a) The count of Id lines: two of them, where the last one is new.
  const two = repairPlanText(HAND, {
    setId: (raw, id) => ensureMetadataInRaw(raw, ID_KEY, id) + '\n- **Id:** ' + id,
  });
  truthy(two.errors.some(e => /the warnings changed/.test(e)), 'core (a): a repaired card with two Id lines is stopped');
}

// A new UUID that is already in the file is never used.
{
  const queue = [ORIGINAL_ID, '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333',
    '44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
    '77777777-7777-4777-8777-777777777777'];
  // If more cards are repaired than expected the list runs out. Then a real UUID, since
  // `undefined` would loop.
  const r = repairPlanText(HAND, { mint: () => queue.shift() ?? randomUUID() });
  eq(r.ok, true, 'core: the repair goes through when a new UUID collides');
  eq(r.changes.some(c => c.newId === ORIGINAL_ID), false, 'core: an existing id is never given out again');
}

// ── 2. The server and the CLI ──

function freePort() {
  return new Promise<any>(r => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = (probe.address() as AddressInfo);
      probe.close(() => r(port));
    });
  });
}

const dir = mkdtempSync(resolve(tmpdir(), 'wahss-repair-'));
const stateDir = resolve(dir, 'logs');
const planL = resolve(dir, 'L', 'PLAN.md');
const planM = resolve(dir, 'M', 'PLAN.md');
const planS = resolve(dir, 'S', 'PLAN.md');
const planR = resolve(dir, 'R', 'PLAN.md');
const planU = resolve(dir, 'U', 'PLAN.md');
const configPath = resolve(dir, 'config.json');
const historyPath = resolve(stateDir, 'card-history.jsonl');
let server = null;

try {
  mkdirSync(dirname(planL), { recursive: true });
  mkdirSync(dirname(planM), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(planL, HAND, 'utf8');
  writeFileSync(planM, HAND, 'utf8');
  mkdirSync(dirname(planS), { recursive: true });
  writeFileSync(planS, SWEDISH_HEALTHY, 'utf8');
  // A Swedish file without a header, with a heading.
  mkdirSync(dirname(planR), { recursive: true });
  const R_LINES = ['## Backlog', '', '### A heading', '- **Id:** h:a-heading', '', '### A card', 'm-r', '- **Typ:** bug', '- **Id:** r-1:x', '', '## Doing', '', '## Done', ''];
  writeFileSync(planR, R_LINES.join('\n'), 'utf8');
  mkdirSync(dirname(planU), { recursive: true });
  writeFileSync(planU, R_LINES.join('\n'), 'utf8');
  writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'L', path: planL }, { name: 'M', path: planM }, { name: 'S', path: planS }, { name: 'R', path: planR }, { name: 'U', path: planU }] }), 'utf8');

  // History under the derived id of the card without an Id, in the right project and in
  // another one that must not be touched, and one line for a healthy card. The first two lines
  // belong to an EARLIER card with the same derived id, which was archived: they stand before
  // the archive line and must stay.
  const hist = [
    { ts: '2026-09-28T10:00:00.000Z', project: 'L', cardId: '2026-08-01:handwritten-without-id', action: 'create', writer: 'me' },
    { ts: '2026-09-30T10:00:00.000Z', project: 'L', cardId: '2026-08-01:handwritten-without-id', action: 'archive', writer: 'me' },
    { ts: '2026-10-01T10:00:00.000Z', project: 'L', cardId: '2026-08-01:handwritten-without-id', action: 'create', writer: 'me' },
    { ts: '2026-10-02T10:00:00.000Z', project: 'L', cardId: '2026-08-01:handwritten-without-id', action: 'move', writer: 'code', from: 'backlog', to: 'doing' },
    { ts: '2026-10-03T10:00:00.000Z', project: 'M', cardId: '2026-08-01:handwritten-without-id', action: 'create', writer: 'me' },
    { ts: '2026-10-04T10:00:00.000Z', project: 'L', cardId: ORIGINAL_ID, action: 'create', writer: 'me' },
  ];
  writeFileSync(historyPath, hist.map(h => JSON.stringify(h)).join('\n') + '\n', 'utf8');

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  server = spawn('node', [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      WAHSS_CONFIG: configPath,
      WAHSS_STATE_DIR: stateDir,
      XPC_SERVICE_NAME: '',
      OPENAI_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  server.stdout.on('data', d => { bootLog += d; });
  server.stderr.on('data', d => { bootLog += d; });
  {
    const end = Date.now() + 120_000;
    let up = false;
    while (!up && Date.now() < end) {
      try { up = (await fetch(`${url}/api/projects`)).ok; } catch { /* not up yet */ }
      if (!up) await new Promise<void>(r => setTimeout(r, 100));
    }
    if (!up) { console.log(bootLog); throw new Error('the server did not start'); }
  }

  const cli = { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' };
  const web = { 'Content-Type': 'application/json' };
  const call = async (method, path, body?, headers: Record<string, string> = cli) => {
    const res = await fetch(`${url}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, data };
  };
  const enc = encodeURIComponent;
  const L = () => readFileSync(planL, 'utf8');
  const mtimeL = () => statSync(planL).mtimeMs;

  // ── The board says that the file needs a repair ──
  {
    const b = await call('GET', '/api/board/L', null, web);
    eq(b.data?.repair?.idIssues, 6, 'board: repair.idIssues counts the cards that need a repair');
  }

  // ── The dry run reports and writes nothing ──
  {
    const before = L(), m = mtimeL();
    const g = await call('GET', '/api/repair/L');
    eq(g.status, 200, 'GET repair → 200');
    eq(g.data?.write, false, 'GET repair is a dry run');
    eq((g.data?.changes || []).length, 6, 'GET repair reports six repairs');
    eq(g.data?.mtime, m, 'GET repair has the file\'s mtime');
    truthy((g.data?.structure || []).length > 0, 'GET repair has the structure check');
    const p = await call('POST', '/api/repair/L', {});
    eq(p.status, 200, 'POST repair without write → 200');
    eq(p.data?.write, false, 'POST repair without write is a dry run');
    eq(L(), before, 'the dry runs wrote nothing');
    eq(mtimeL(), m, '...and did not touch the file\'s mtime');
  }

  // ── Writing needs write:true (a boolean) and mtime ──
  {
    const before = L();
    const a = await call('POST', '/api/repair/L', { write: true });
    eq(a.status, 400, 'write without mtime → 400');
    const b = await call('POST', '/api/repair/L', { write: 'true', mtime: mtimeL() });
    eq(b.status, 400, 'write as a string → 400 (never only truthy)');
    const c = await call('POST', '/api/repair/L', { write: true, mtime: String(mtimeL()) });
    eq(c.status, 400, 'mtime as a string → 400');
    const d = await call('POST', '/api/repair/L', { write: true, mtime: mtimeL(), extra: 1 });
    eq(d.status, 400, 'CLI: an unknown field → 400');
    eq(L(), before, 'none of the rejected calls wrote');
  }

  // ── An old mtime: 409, nothing written, for the CLI too ──
  {
    const before = L();
    const r = await call('POST', '/api/repair/L', { write: true, mtime: mtimeL() - 5000 });
    eq(r.status, 409, 'write with an old mtime → 409');
    eq(L(), before, '409: nothing was written');
  }

  // ── A locked card: 423, nothing written ──
  {
    const lock = await call('POST', '/api/lock', { project: 'L', cardId: '2026-08-01:handwritten-without-id', locker: 'ui-test', ttlSeconds: 60 });
    eq(lock.status, 200, 'lock the card without an Id');
    const before = L();
    const r = await call('POST', '/api/repair/L', { write: true, mtime: mtimeL() });
    eq(r.status, 423, 'repair with a locked card → 423');
    truthy((r.data?.locks || []).some(l => l.cardId === '2026-08-01:handwritten-without-id'), '423 points out the locked card');
    eq(r.data?.lock?.cardId, '2026-08-01:handwritten-without-id', '423 has lock like the card routes (the CLI\'s --wait reads it)');
    eq(r.data?.forceRefused, false, '423 has forceRefused');
    eq(L(), before, '423: nothing was written');
    // A lock on a card that the repair does not touch does not block it.
    await call('DELETE', `/api/lock/${enc(lock.data.lock.lockId)}`);
    const other = await call('POST', '/api/lock', { project: 'L', cardId: ORIGINAL_ID, locker: 'ui-test', ttlSeconds: 60 });
    eq(other.status, 200, 'lock a healthy card');
    globalThis.__otherLock = other.data.lock.lockId;
  }

  // ── Writing ──
  let missingNewId = null;
  {
    // The caller holds a lock on a card that is repaired (wahss begin, then repair --write):
    // it is let through, and the lock must follow the card to its new id instead of staying on
    // one that does not exist.
    const holder = await call('POST', '/api/lock', { project: 'L', cardId: '2026-08-01:handwritten-without-id', locker: 'cli-test', ttlSeconds: 60 });
    eq(holder.status, 200, 'the caller locks the card without an Id');
    const holderLock = holder.data.lock.lockId;
    const r = await call('POST', '/api/repair/L', { write: true, mtime: mtimeL() }, { ...cli, 'X-Wahss-Lock-Id': holderLock });
    eq(r.status, 200, 'write → 200 (a lock on an untouched card does not block, and the holder\'s own is let through)');
    eq(r.data?.write, true, 'the response says that it was written');
    eq((r.data?.changes || []).length, 6, 'six cards repaired');
    const text = L();
    for (const c of cardsOf(text)) eq(idLineCount(c.raw), 1, `server: "${c.title}" has exactly one Id line`);
    eq(new Set(cardsOf(text).map(c => c.id)).size, cardsOf(text).length, 'server: every id is unique');
    eq(withoutIdLines(text), withoutIdLines(HAND), 'server: everything except Id lines byte-exact');
    missingNewId = byMarker(text, 'missing').id;
    eq(r.data.changes.find(c => c.oldId === '2026-08-01:handwritten-without-id')?.newId, missingNewId, 'the response gives the new id');
    truthy(UUID_RE.test(missingNewId || ''), 'the card without an Id got a UUID');
    eq(r.data?.history?.translated, 2, 'the response says that two history lines were translated');

    // The card history follows, only in the right project.
    const lines = readFileSync(historyPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    eq(lines.filter(x => x.project === 'L' && x.cardId === missingNewId).map(x => x.action), ['create', 'move', 'repair-id'],
      'history: the lines of L under the derived id now have the new id, and the repair is logged after them');
    eq(lines.find(x => x.action === 'repair-id' && x.cardId === missingNewId)?.oldId, '2026-08-01:handwritten-without-id',
      'history: the repair-id line has the old id');
    eq(lines.filter(x => x.project === 'L' && x.cardId === '2026-08-01:handwritten-without-id').map(x => x.ts), ['2026-09-28T10:00:00.000Z', '2026-09-30T10:00:00.000Z'],
      'history: the lines of the earlier (archived) card with the same id are untouched');
    eq(lines.filter(x => x.project === 'M' && x.cardId === '2026-08-01:handwritten-without-id').length, 1,
      'history: another project\'s line with the same id is untouched');
    eq(lines.filter(x => x.cardId === ORIGINAL_ID).length, 1, 'history: a healthy card\'s line is untouched');
    await call('DELETE', `/api/lock/${enc(globalThis.__otherLock)}`);

    const b = await call('GET', '/api/board/L', null, web);
    eq(b.data?.repair?.idIssues, 0, 'board: repair.idIssues is 0 after the repair');
    eq((b.data?.locks || []).filter(l => l.lockId === holderLock).map(l => l.cardId), [missingNewId],
      'lock: the holder\'s lock followed the card to the new id, and none is left on the old one');
    await call('DELETE', `/api/lock/${enc(holderLock)}`);

    // The server must record its own write. Otherwise a tool that compares serverMtime with
    // the file would take every `wahss repair --write` for a write past the server.
    const p = await call('GET', '/api/projects', null, web);
    const projL = (Array.isArray(p.data) ? p.data : p.data?.projects || []).find(x => x.name === 'L');
    eq(projL?.serverMtime, r.data.mtime, 'projects: serverMtime is the repair\'s mtime');
  }

  // ── The second run: no change, no write ──
  {
    const before = L(), m = mtimeL();
    const g = await call('GET', '/api/repair/L');
    eq((g.data?.changes || []).length, 0, 'the second dry run: nothing to repair');
    const w = await call('POST', '/api/repair/L', { write: true, mtime: m });
    eq(w.status, 200, 'the second write → 200');
    eq((w.data?.changes || []).length, 0, '...without repairs');
    eq(L(), before, 'the second write: no change');
    eq(mtimeL(), m, '...and the file was not written at all');
  }

  // ── A repaired card keeps its id when it is renamed ──
  {
    const r = await call('PATCH', `/api/cards/L/${enc(missingNewId)}`, { title: 'Renamed after repair' });
    eq(r.status, 200, 'renaming a repaired card → 200');
    eq(r.data?.card?.id, missingNewId, 'the repaired card keeps its id after a rename');
    eq(byMarker(L(), 'missing')?.id, missingNewId, '...on disk too');
  }

  // ── The CLI: wahss repair is a dry run, --write writes ──
  {
    const runCli = (args) => new Promise<any>((res) => {
      const child = spawn('node', [WAHSS_BIN, ...args], {
        env: { ...process.env, WAHSS_URL: url, WAHSS_LOCK_FILE: resolve(dir, 'lock.json') },
      });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('close', code => res({ code, out, err }));
    });
    const before = readFileSync(planM, 'utf8');
    const dry = await runCli(['repair', '--project', 'M']);
    eq(dry.code, 0, 'CLI dry run → exit 0');
    truthy(/Handwritten without Id/.test(dry.out) && /The copy/.test(dry.out), 'CLI dry run lists the cards');
    truthy(/--write/.test(dry.out), 'CLI dry run says how to write');
    eq(readFileSync(planM, 'utf8'), before, 'CLI dry run wrote nothing');

    const real = await runCli(['repair', '--project', 'M', '--write']);
    eq(real.code, 0, `CLI --write → exit 0 ${real.err}`);
    const after = readFileSync(planM, 'utf8');
    for (const c of cardsOf(after)) eq(idLineCount(c.raw), 1, `CLI: "${c.title}" has exactly one Id line`);
    eq(withoutIdLines(after), withoutIdLines(HAND), 'CLI: everything except Id lines byte-exact');

    const again = await runCli(['repair', '--project', 'M', '--write']);
    eq(again.code, 0, 'CLI second --write → exit 0');
    eq(readFileSync(planM, 'utf8'), after, 'CLI second --write: no change');
  }

  // ── The change of language through the server and the CLI ──
  {
    const S = () => readFileSync(planS, 'utf8');
    const mtimeS = () => statSync(planS).mtimeMs;
    const runCli = (args) => new Promise<any>((res) => {
      const child = spawn('node', [WAHSS_BIN, ...args], {
        env: { ...process.env, WAHSS_URL: url, WAHSS_LOCK_FILE: resolve(dir, 'lock-s.json') },
      });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('close', code => res({ code, out, err }));
    });
    // The board does not ask for a repair because of the language: its banner is about ids.
    eq((await call('GET', '/api/board/S')).data?.repair?.idIssues, 0, 'language: the board reports no Id problems for a file with Swedish field lines');

    // The dry run says what will change and writes nothing.
    const m0 = mtimeS();
    const dry = await call('GET', '/api/repair/S');
    eq([dry.status, dry.data?.ok, dry.data?.changes?.length, dry.data?.fieldLines], [200, true, 0, SWEDISH_LINES - 2], 'language: the dry run reports the number of field lines');
    eq([S(), mtimeS()], [SWEDISH_HEALTHY, m0], 'language: the dry run wrote nothing');
    const cliDry = await runCli(['repair', '--project', 'S']);
    eq([cliDry.code, cliDry.out.includes(`${SWEDISH_LINES - 2} field lines`), /--write/.test(cliDry.out), S()],
      [0, true, true, SWEDISH_HEALTHY], 'language: the CLI\'s dry run says the number and how to write, and writes nothing');

    // The file changed after the dry run: 409, nothing written.
    const old = await call('POST', '/api/repair/S', { write: true, mtime: m0 - 5000 });
    eq([old.status, S()], [409, SWEDISH_HEALTHY], 'language: a write with an old mtime → 409 and the file untouched');

    // A locked card, any card, though none needs a new Id: 423.
    const lock = await call('POST', '/api/lock', { project: 'S', cardId: '2026-08-04:ongoing', locker: 'ui-test', ttlSeconds: 60 });
    eq(lock.status, 200, 'language: lock a card in the file');
    const locked = await call('POST', '/api/repair/S', { write: true, mtime: mtimeS() });
    eq([locked.status, (locked.data?.locks || []).map(l => l.cardId), S()], [423, ['2026-08-04:ongoing'], SWEDISH_HEALTHY],
      'language: a locked card in the file → 423 that points it out, and the file untouched');
    await call('DELETE', `/api/lock/${enc(lock.data.lock.lockId)}`);

    // The write: the file becomes the English one, byte for byte, and no history lines are
    // touched.
    const histBefore = readFileSync(historyPath, 'utf8');
    const real = await runCli(['repair', '--project', 'S', '--write']);
    eq([real.code, real.out.includes(`${SWEDISH_LINES - 2} field lines`)], [0, true], `language: CLI --write says what was written ${real.err}`);
    eq(S(), ENGLISH_HEALTHY, 'language: the file on disk is the English one, byte for byte');
    eq(readFileSync(historyPath, 'utf8'), histBefore, 'language: the card history is untouched (no ids changed)');

    // The second run: nothing to do, the file is not written.
    const m1 = mtimeS();
    const other = await call('GET', '/api/repair/S');
    eq([other.data?.changes?.length, other.data?.fieldLines], [0, 0], 'language: the second dry run reports zero');
    const cliAgain = await runCli(['repair', '--project', 'S', '--write']);
    eq([cliAgain.code, S(), mtimeS()], [0, ENGLISH_HEALTHY, m1], 'language: the second --write writes nothing');
  }

  // ── A lock on a heading stops the change of language, and a file that starts with a column
  // heading is translated ──
  {
    const R = () => readFileSync(planR, 'utf8');
    const lock = await call('POST', '/api/lock', { project: 'R', cardId: 'h:a-heading', locker: 'ui-test', ttlSeconds: 60 });
    eq(lock.status, 200, 'heading lock: the heading can be locked');
    const locked = await call('POST', '/api/repair/R', { write: true, mtime: statSync(planR).mtimeMs });
    eq([locked.status, (locked.data?.locks || []).map(l => l.cardId), R()], [423, ['h:a-heading'], R_LINES.join('\n')], 'heading lock: the change of language → 423 that points out the heading, and the file untouched');
    await call('DELETE', `/api/lock/${enc(lock.data.lock.lockId)}`);
    const written = await call('POST', '/api/repair/R', { write: true, mtime: statSync(planR).mtimeMs });
    eq([written.status, written.data?.fieldLines, R()], [200, 1, R_LINES.join('\n').replace('- **Typ:** bug', '- **Type:** bug')],
      'no header: the write through the server translates the file, without a blank line at the start');

    // The same file through the CLI: the dry run says one field line and writes nothing.
    const runCli = (args) => new Promise<any>((res) => {
      const child = spawn('node', [WAHSS_BIN, ...args], {
        env: { ...process.env, WAHSS_URL: url, WAHSS_LOCK_FILE: resolve(dir, 'lock-u.json') },
      });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('close', code => res({ code, out, err }));
    });
    const U = () => readFileSync(planU, 'utf8');
    const dry = await runCli(['repair', '--project', 'U']);
    eq([dry.code, dry.out.includes('1 field line'), U()], [0, true, R_LINES.join('\n')],
      `no header: the CLI's dry run reports the field line and writes nothing ${dry.err}`);
    const real = await runCli(['repair', '--project', 'U', '--write']);
    eq([real.code, real.out.includes('1 field line'), U()],
      [0, true, R_LINES.join('\n').replace('- **Typ:** bug', '- **Type:** bug')], `no header: CLI --write translates the file ${real.err}`);
  }
} finally {
  if (server) server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nrepair-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
