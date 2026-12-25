// The text of ARCHIVE.md (server/archive-file.ts): a new archive, and an archive
// that already exists, in English or in Swedish. The expected texts are written
// by hand. The registered projects' own archives are read, never written.
import { existsSync, readFileSync } from 'node:fs';
import { addToArchive, newArchive } from './archive-file.ts';
import { loadConfig, expandPath } from './project-registry.ts';
import { publicDoc } from '../tools/package/public-docs.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const JAN = new Date(2031, 0, 5);
const BACKLOG = { id: 'backlog', name: 'Backlog' };
const DONE = { id: 'done', name: 'Done' };
const CARD = '### New\n<!-- kept -->\nText.\n- **Id:** n-1\n\n---\n';
const BODY = '<!-- kept -->\nText.\n- **Id:** n-1';

// ── A new archive ───────────────────────────────────────────────────────────
eq(addToArchive(null, 'P', CARD, DONE, JAN),
  `# P – Archive\n\nFinished cards from \`PLAN.md\`. Newest first.\n\n---\n\n## 2031-01\n\n### New\n${BODY}\n\n`, 'new: heading, introduction, month and card');
eq(readFileSync(publicDoc('docs/format.md'), 'utf8').includes(newArchive('Coffee timer')), true, 'new: the same first lines as in format.md');
eq(addToArchive(null, 'P', CARD, BACKLOG, JAN).includes('### New (archived from Backlog, not done)\n'), true, 'new: a card from another column gets a note');
eq(addToArchive(null, 'P', CARD, undefined, JAN).includes('### New\n'), true, 'new: a card trimmed from Done gets none');
eq(addToArchive(null, 'P', '#### Small\nx\n', { id: 'a', name: 'A $& $1' }, JAN).includes('#### Small (archived from A $& $1, not done)\nx\n'), true, 'new: a #### card, and a $ in the name of the column');

// ── An archive that exists ──────────────────────────────────────────────────
const SV = '# P – Arkiv\n\nÄldre kort från `PLAN.md`. Nyaste överst.\n\n---\n\n';
const EN = newArchive('P');
const OLD = '### Old\nx\n- **Id:** o-1\n';
for (const [name, intro, note] of [['Swedish', SV, '(arkiverat utan åtgärd från Backlog)'], ['English', EN, '(archived from Backlog, not done)']]) {
  eq(addToArchive(`${intro}## 2031-01\n\n${OLD}`, 'P', CARD, BACKLOG, JAN), `${intro}## 2031-01\n\n### New ${note}\n${BODY}\n\n${OLD}`, `${name}: first in a month that exists`);
  eq(addToArchive(`${intro}## 2030-12\n\n${OLD}`, 'P', CARD, BACKLOG, JAN), `${intro}## 2031-01\n\n### New ${note}\n${BODY}\n\n## 2030-12\n\n${OLD}`, `${name}: a new month goes first, without a second introduction`);
}
const NO_RULE = '# P – Arkiv\n\n## Arkiverat 2030-06-17\n\n### Old\nx\n';
eq(addToArchive(NO_RULE, 'P', CARD, DONE, JAN), `${NO_RULE}\n## 2031-01\n\n### New\n${BODY}\n`, 'no --- after the introduction: the month goes last');
const RULE_IN_CARD = '# P – Archive\n\n## 2030-12\n\n### Old\na\n\n---\n\nb\n';
eq(addToArchive(RULE_IN_CARD, 'P', CARD, DONE, JAN), RULE_IN_CARD.replace('## 2030-12', `## 2031-01\n\n### New\n${BODY}\n\n## 2030-12`), 'no --- after the introduction, but one in a card: a new month goes before the first month');
const crlf = (text: string) => text.replace(/\n/g, '\r\n');
eq(addToArchive(crlf(`${SV}## 2031-01\n\n${OLD}`), 'P', CARD, DONE, JAN), `${SV}## 2031-01\n\n### New\n${BODY}\n\n${OLD}`, 'CRLF: the month is found, and the file gets LF');

// The language is the file's: the heading or an earlier note, never the text of a card.
eq(addToArchive('# P – Archive\n\n---\n\n## 2030-12\n\n### Old (arkiverat utan åtgärd från Later)\nx\n', 'P', CARD, BACKLOG, JAN).includes('### New (arkiverat utan åtgärd från Backlog)\n'), true, 'language: an English heading, but Swedish notes');
eq(addToArchive(`${EN}## 2030-12\n\n### Old\nIt said "# Arkiv" and (arkiverat utan åtgärd från Later).\n`, 'P', CARD, BACKLOG, JAN).includes('### New (archived from Backlog, not done)\n'), true, 'language: the text of a card does not count');

// A project called Arkiv has an English archive, and so has a card about a Swedish one.
for (const [name, text] of [
  ['a new archive of a project called Arkiv', newArchive('Arkiv')],
  ['a new archive of a project whose name ends in Arkiv', newArchive('Foto – Arkiv')],
  ['a card with a # line in its text', '# P – Archive\n\n## 2030-12\n\n### Old\n```\n# Arkiv\n```\n'],
  ['a card with a note in a code block', '# P – Archive\n\n## 2030-12\n\n### Old\n```\n### X (arkiverat utan åtgärd från Later)\n```\n'],
  ['a card whose text mentions a note', '# P – Archive\n\n## 2030-12\n\n### Old\nIt said (arkiverat utan åtgärd från Later)\n'],
  ['a card with a note in its title, in an archive from this version', `${EN}## 2030-12\n\n### X (arkiverat utan åtgärd från Later)\nx\n`],
]) eq(addToArchive(text, 'P', CARD, BACKLOG, JAN).includes('### New (archived from Backlog, not done)\n'), true, `language: ${name} is in English`);
for (const heading of ['# Arkiv', '# P – Arkiv', '# P - Arkivskett', '# Arkiv – Arkiv'])
  eq(addToArchive(`${heading}\n\n## 2030-12\n\n### Old\nx\n`, 'P', CARD, BACKLOG, JAN).includes('### New (arkiverat utan åtgärd från Backlog)\n'), true, `language: "${heading}" is a Swedish archive`);

// ── The registered archives, read only ──────────────────────────────────────
let read = 0;
for (const p of loadConfig().projects) {
  const path = expandPath(p.path).replace(/PLAN\.md$/, 'ARCHIVE.md');
  if (!existsSync(path)) continue;
  const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  const swedish = /^# .*Arkiv|arkiverat utan åtgärd/m.test(text);
  for (const now of [new Date(), new Date(2099, 0, 1)]) {
    const got = addToArchive(text, p.name, CARD, BACKLOG, now);
    const block = `### New ${swedish ? '(arkiverat utan åtgärd från Backlog)' : '(archived from Backlog, not done)'}\n${BODY}`;
    const [before, after] = got.split(block);
    // Without the card and a heading for the new month, only blank lines may differ.
    const month = text.includes(`\n## ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}\n`) ? '' : /## \d{4}-\d\d\n\n$/.exec(before ?? '')?.[0] ?? '(no month)';
    const rest = month ? before.slice(0, -month.length) + after : before + after;
    const lines = (t: string) => t.split('\n').filter(l => l !== '');
    eq(JSON.stringify(lines(rest)) === JSON.stringify(lines(text)), true, `${p.name} (${now.getFullYear()}): every line that was there is still there, in the same order`);
  }
  read++;
}
console.log(`Archives read: ${read}.`);

console.log(`\narchive-file-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
