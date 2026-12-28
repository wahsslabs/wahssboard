// Reads every registered PLAN.md, parses it, serialises it unchanged and compares the whole
// file, no lines exempt.
//
// Fields are written in English, so the requirement has two halves:
//
// - Line by line: the result is the file with every Swedish field line translated by an
// independent translator, `translateLine` below, which uses literal strings and not the server's
// table. For a file without Swedish field lines that is the file itself, so the result must be
// byte-exact.
// - A fixed point: reading and writing once more changes nothing.

import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { REGISTRY_PATH } from './paths.ts';
import { loadConfig, expandPath } from './project-registry.ts';
import { emptyRegistryError, expectedAfterWrite, samplePlans } from '../tools/registry-check.ts';
import { parsePlan, serializePlan, ensureMetadataInRaw, removeMetadataInRaw, isColumnHeadingLine } from './parser.ts';
import { setTitleInRaw } from './card-raw.ts';
import { sanitizeHtml, findDisallowedTags } from './html-sanitize.ts';

// The list comes from the project registry, through the same module as the server, so a new
// project is included when it is registered. A hard-coded list measured a part of them and
// looked complete. WAHSS_ROUNDTRIP_CONFIG is for tests only: unit-test.ts points it to made-up
// configs to prove that the error and warning branches below fire.
const CONFIG_PATH = process.env.WAHSS_ROUNDTRIP_CONFIG || REGISTRY_PATH;
let projects = [];
// An unreadable registry fails the test, and so does an empty one when the server has written,
// but last, so the checks below still run.
let registryError = null;
try {
  projects = loadConfig(CONFIG_PATH).projects;
  if (projects.length === 0) registryError = emptyRegistryError(CONFIG_PATH);
} catch (e) { registryError = e.message; }

// Every registered entry counts in the total. One that is skipped is printed with the reason
// and never removed, so "N of N" cannot appear when less than everything was measured.
const REGISTERED = projects;

// A PLAN.md can be missing for two reasons, told apart by the project folder. Without the
// folder, the repository is not checked out here: a warning. With the folder but no file, the
// config is wrong: a failure. Otherwise the difference would rest on someone reading the
// coverage line. A renamed project folder still looks like the first case.
const candidates = REGISTERED.map(p => ({ p, path: expandPath(p.path) }));
const FILES = candidates.filter(c => existsSync(c.path)).map(c => c.p);
const NOT_CHECKED_OUT = candidates.filter(c => !existsSync(c.path) && !existsSync(dirname(c.path))).map(c => c.p);
const CONFIG_ROOT = candidates.filter(c => !existsSync(c.path) && existsSync(dirname(c.path))).map(c => c.p);

// The independent translator, deliberately simpler than the server: a line that starts exactly
// with `- **<Swedish name>:**` gets the name replaced, and a value that is exactly a Swedish
// value word gets that replaced. It knows nothing of cards or comments. Where the two
// disagree, read the difference instead of adding a rule here. The words are literals, so a
// row removed from the server's table fails the test.
const SWEDISH_FIELDS = [
  ['Värde', 'Value'], ['Storlek', 'Size'], ['Typ', 'Type'], ['Tilldelad', 'Assigned'],
  ['Tillagd', 'Added'], ['Planerad', 'Planned'], ['Startad', 'Started'], ['Klar', 'Completed'],
];
const SWEDISH_WORDS = {
  Value: [['hög', 'high'], ['medel', 'medium'], ['låg', 'low']],
  Assigned: [['människa', 'human']],
};
function translateLine(text) {
  let changed = 0;
  const lines = text.split('\n').map((line) => {
    for (const [sv, en] of SWEDISH_FIELDS) {
      const header = `- **${sv}:**`;
      if (!line.startsWith(header)) continue;
      let rest = line.slice(header.length);
      for (const [svWords, enWords] of SWEDISH_WORDS[en] || []) {
        if (rest === ` ${svWords}`) rest = ` ${enWords}`;
      }
      changed++;
      return `- **${en}:**${rest}`;
    }
    return line;
  });
  return { text: lines.join('\n'), changed };
}
const identity = p => p.columns.map(c => ({ id: c.id, cards: c.cards.map(card => ({ id: card.id })) }));

// The made-up plans (server/test-plans/) go through the same proof in every
// run. They are counted apart: the coverage line below is about registered plans.
const samples = samplePlans();

let failed = 0;
let swedishLines = 0;
for (const proj of [...FILES, ...samples.plans]) {
  const isSample = samples.plans.includes(proj);
  const rel = proj.path;
  const path = expandPath(rel);
  const original = readFileSync(path, 'utf8');
  // A file the parser refuses is one red line, not a crash that hides the rest.
  let parsed;
  try { parsed = parsePlan(original); } catch (e) {
    console.log(`DIFF  ${rel}  – ${e.message}`);
    failed++;
    continue;
  }
  // The unchanged state: the same cards in the same columns in the same order
  const serialized = serializePlan(parsed, identity(parsed));

  // Line by line. `a` is the original for a file without Swedish field lines.
  const answerKey = translateLine(isSample ? expectedAfterWrite(original) : original);
  if (!isSample) swedishLines += answerKey.changed;
  const a = answerKey.text;
  const b = serialized;
  // The fixed point: read what was written and write it once more.
  const reread = parsePlan(serialized);
  const fixedPoint = serializePlan(reread, identity(reread)) === serialized;
  if (!fixedPoint) console.log(`FIXED POINT DIFF  ${rel}: the second write changes the file`);
  const same = a === b && fixedPoint;
  console.log(`${same ? 'OK ' : 'DIFF'}  ${rel}  cols=${parsed.columns.length}  cards=${parsed.columns.reduce((n,c)=>n+c.cards.length,0)}${answerKey.changed ? `  Swedish field lines=${answerKey.changed}` : ''}`);
  if (!same) failed++;
  if (a !== b) {
    // show the first difference
    const aLines = a.split('\n');
    const bLines = b.split('\n');
    const max = Math.max(aLines.length, bLines.length);
    for (let i = 0; i < max; i++) {
      if (aLines[i] !== bLines[i]) {
        console.log(`  first diff at line ${i + 1}:`);
        console.log(`    orig: ${JSON.stringify(aLines[i])}`);
        console.log(`    out : ${JSON.stringify(bLines[i])}`);
        // show the context
        for (let j = Math.max(0, i - 2); j < Math.min(max, i + 5); j++) {
          if (j === i) continue;
          if (aLines[j] !== bLines[j]) {
            console.log(`    line ${j + 1} also differs`);
            console.log(`      orig: ${JSON.stringify(aLines[j])}`);
            console.log(`      out : ${JSON.stringify(bLines[j])}`);
          }
        }
        break;
      }
    }
    console.log(`  total lines: orig=${aLines.length} out=${bLines.length}`);
  }
}

for (const p of NOT_CHECKED_OUT) {
  console.log(`WARNING  ${p.path}: the project folder is not here, skipped`);
}
for (const p of CONFIG_ROOT) {
  console.log(`ERROR    ${p.path}: the project folder exists but PLAN.md is missing (file renamed or deleted, wrong path in config.json, or a newly registered project: run wahss init --project NAME)`);
}
// Everything that was not measured counts here, a wrong config included: the coverage line is
// the one signal to trust, so it cannot leave out a file because it is also an error.
const skipped = NOT_CHECKED_OUT.length + CONFIG_ROOT.length;
console.log(`\nCoverage: ${FILES.length} of ${REGISTERED.length} registered PLAN.md round-tripped${skipped ? ` (${skipped} skipped)` : ''}.`);
console.log(`Made-up plans: ${samples.plans.length} read.`);
// How much was the line-by-line proof and not pure byte equality. Zero means that every file
// was already English.
console.log(`Swedish field lines: ${swedishLines} (written in English, all other lines byte-exact).`);

// Zero files measured would look like a green test. An empty registry is allowed in a fresh
// clone (tools/registry-check.ts), with a warning.
if (registryError) {
  console.log(`ERROR    ${registryError}`);
} else if (REGISTERED.length === 0) {
  console.log(`WARNING  the registry ${CONFIG_PATH} is empty or missing, so no real PLAN.md was tested.`);
}

// Every check below always runs; the exit code is collected and used last. Exiting at the
// first failure would hide the others.
let exitCode = registryError ? 1 : 0;
if (samples.error) {
  console.log(`ERROR    ${samples.error}`);
  exitCode = 1;
}

if (failed) {
  console.log(`${failed} file(s) failed the round trip.`);
  exitCode = 1;
}
// The project is here but the file the config points to is not, so the config is wrong and
// would quietly take a file out of the test. Correct the path or remove the entry.
if (CONFIG_ROOT.length) {
  console.log(`${CONFIG_ROOT.length} registered PLAN.md missing although the project folder exists: correct config.json, or run wahss init for a newly registered project.`);
  exitCode = 1;
}
// A project that is not checked out does not fail the test. It stays in the total and is
// printed.

// ── Line endings: CRLF is migrated, U+2028 gives a clear error ──
// parsePlan normalises CRLF, and the serialiser writes LF, so the next write migrates the
// file. That is the one exception from a byte-exact round trip. The guard against a heading
// that cannot be parsed is still needed for U+2028 and U+2029, which do not split on \\u000A
// and are not matched by `.` in a regex.
//
// The characters are written as escapes, never as literals: a literal control byte makes grep
// treat the file as binary and find nothing in it.
{
  // (a) A CRLF file is parsed.
  const crlf = [
    '# P', '', '## 📋 Backlog',
    '### First card', 'text', '- **Type:** bug', '',
    '### Card with broken line ending', 'text', '- **Type:** bug', '',
  ].join('\r\n');
  let crlfError = null;
  let crlfParsed = null;
  try { crlfParsed = parsePlan(crlf); } catch (e) { crlfError = e.message; }

  // (b) The migration: the expected result is the same content written with LF from the start.
  const lfOriginal = crlf.split('\u000D\n').join('\n');
  const lfParsed = parsePlan(lfOriginal);
  const crlfAsLf = serializePlan(lfParsed, lfParsed.columns.map(k => ({ id: k.id, cards: k.cards.map(x => ({ id: x.id })) })));
  let crlfOut = null;
  if (crlfParsed) {
    crlfOut = serializePlan(crlfParsed, crlfParsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) })));
  }

  // (c) U+2028 in a heading gives a clear error. The broken card is last, or a wrong line
  // number would come out right by accident, and its title does not hold the word the
  // assertion looks for, since the message echoes the heading.
  const broken = [
    '# P', '', '## 📋 Backlog',
    '### First card', 'text', '- **Type:** bug', '',
    '### Card with invisible characters\u2028and more', 'text', '- **Type:** bug', '',
  ].join('\n');
  let errorMessage = null;
  try { parsePlan(broken); } catch (e) { errorMessage = e.message; }

  const checks = [
    [crlfError === null, 'a CRLF file is parsed instead of throwing'],
    [crlfParsed && crlfParsed.columns[0].cards.length === 2, 'a CRLF file gives both cards'],
    [crlfParsed && crlfParsed.columns[0].cards[1].title === 'Card with broken line ending',
      'CRLF file: the title carries no line-ending character'],
    // "No CR left" is not enough: replacing CR with LF instead of joining the pair would give
    // a blank line after every line. So compare with the LF version byte for byte.
    [crlfOut !== null && crlfOut === crlfAsLf,
      'the CRLF file is migrated to exactly its LF counterpart, not only free of CR'],
    // CONTROL: an LF file still makes a byte-exact round trip.
    [(() => {
      const lf = ['# P', '', 'Last updated: 2020-01-01 00:00', '', '## 📋 Backlog', '### Ordinary card', 'text', '- **Type:** bug', ''].join('\n');
      const parsed = parsePlan(lf);
      const out = serializePlan(parsed, parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) })));
      return out === lf;
    })(), 'CONTROL: an LF file still makes a byte-exact round trip'],
    [errorMessage !== null, 'U+2028 in a heading throws (instead of silently giving the wrong result)'],
    [errorMessage && !/Cannot read properties of null/.test(errorMessage),
      'the error is not the raw TypeError from inside the parser'],
    // Line 8 is the broken card, not line 4, the first line of the column's body.
    [errorMessage && /line 8\b/.test(errorMessage), 'the error points out the right line number'],
    [errorMessage && /backlog/.test(errorMessage), 'the error names the column'],
    [errorMessage && /U\+2028/.test(errorMessage), 'the error mentions the most common cause'],
  ];
  for (const [ok, what] of checks) {
    if (!ok) { console.log(`PARSE DIFF  ${what}`); exitCode = 1; }
  }

  // A lone `-->` on a card's last line, as from `wahss header add "Arrow --> hit"`. Read as the
  // end of a comment it would swallow the block upwards, heading included, and leave the
  // PLAN.md unreadable. findColumnTailStart therefore uses cardCommentMask.
  const arrowCases = [
    // A heading without fields, last in the column: what `header add` creates.
    { lines: ['### Arrow --> hit'], what: 'a heading with an arrow' },
    // An arrow in the value of the last field line.
    { lines: ['### Card', 'text', '- **Note:** migrate Pausat --> Waiting'], what: 'an arrow in the last field line' },
    // An arrow in the description of a card without fields.
    { lines: ['### Card', 'the description points A --> B'], what: 'an arrow last in the description' },
  ];
  for (const { lines, what } of arrowCases) {
    const src = ['# P', '', '## 📋 Backlog', ...lines, '', '## 🚀 Doing', ''].join('\n');
    let parsed = null; let error = null;
    try { parsed = parsePlan(src); } catch (e) { error = e.message; }
    if (error) { console.log(`PARSE DIFF  ${what}: the parser threw ${error}`); exitCode = 1; continue; }
    if (parsed.columns[0].cards.length !== 1) {
      console.log(`PARSE DIFF  ${what}: the card disappeared (got ${parsed.columns[0].cards.length})`); exitCode = 1;
    }
    // The arrow must not move from the card to the column's tail.
    const out = serializePlan(parsed, parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) })));
    if (out !== src) {
      console.log(`PARSE DIFF  ${what}: the round trip is not byte-exact`); exitCode = 1;
    }
  }

  // A heading that itself holds a closed comment, last in the column. Here findColumnTailStart
  // must use cardCommentMask and not commentMask, which would mask the heading line, take the
  // whole block as the column's tail and make the file unreadable.
  {
    // Without a body, or its lines would stop the walk upwards and the fixture would prove
    // nothing.
    const src = ['# P', '', '## 📋 Backlog',
      '### Refactor <!-- old title: X -->', '',
      '## 🚀 Doing', ''].join('\n');
    let parsed = null; let error = null;
    try { parsed = parsePlan(src); } catch (e) { error = e.message; }
    if (error) {
      console.log(`PARSE DIFF  a heading with a closed comment last in the column: the parser threw ${error}`);
      exitCode = 1;
    } else {
      if (parsed.columns[0].cards.length !== 1) {
        console.log('PARSE DIFF  a heading with a closed comment: the card was taken as the column\'s tail'); exitCode = 1;
      }
      const out = serializePlan(parsed, parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) })));
      if (out !== src) {
        console.log('PARSE DIFF  a heading with a closed comment: the round trip is not byte-exact'); exitCode = 1;
      }
    }
  }

  // CONTROL: a real closed comment last in the column still becomes its tail. It belongs to
  // the column, not to the last card.
  {
    const src = ['# P', '', '## 📋 Backlog', '### Card', 'text', '- **Type:** bug', '',
      '<!-- column note -->', '', '## 🚀 Doing', ''].join('\n');
    const parsed = parsePlan(src);
    const card = parsed.columns[0].cards[0];
    if (card.raw.includes('column-note')) {
      console.log('PARSE DIFF  CONTROL: a closed comment is no longer taken as the column\'s tail'); exitCode = 1;
    }
    const out = serializePlan(parsed, parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) })));
    if (out !== src) {
      console.log('PARSE DIFF  CONTROL: a column\'s tail does not make a byte-exact round trip'); exitCode = 1;
    }
  }

  // A lone CR is not normalised. A pattern that included it would split a line in the middle,
  // and `<CR>### Something` in a description would become a new card.
  {
    // A lone CR inside a line must not split it.
    const midCr = ['# P', '', '## 📋 Backlog', '### Card', 'description\u000D### Injected card',
      '- **Type:** bug', '', '## 🚀 Doing', ''].join('\n');
    const midParsed = parsePlan(midCr);
    const midOut = serializePlan(midParsed, midParsed.columns.map(k => ({ id: k.id, cards: k.cards.map(x => ({ id: x.id })) })));
    if (midParsed.columns[0].cards.length !== 1) {
      console.log('PARSE DIFF  a lone CR inside a line turns text into a card'); exitCode = 1;
    }
    if (midOut !== midCr) {
      console.log('PARSE DIFF  a lone CR inside a line is not kept byte for byte'); exitCode = 1;
    }
    // Nor become a column.
    const midCol = ['# P', '', '## 📋 Backlog', '### Card', 'text\u000D## 🚀 Doing',
      '- **Type:** bug', ''].join('\n');
    if (parsePlan(midCol).columns.length !== 1) {
      console.log('PARSE DIFF  a lone CR inside a line turns text into a column'); exitCode = 1;
    }
  }

  // A file without column headings gives its whole content as the header, with the line
  // endings converted there too.
  {
    const withoutLines = ['# Only a header', '', 'no column here', ''];
    const without = withoutLines.join('\u000D\n');
    const pl = parsePlan(without);
    // Compared with the LF version: an empty string is free of CR too, and would delete the
    // whole text.
    if (pl.header !== withoutLines.join('\n')) {
      console.log('PARSE DIFF  a file without columns does not keep its header'); exitCode = 1;
    }
  }

  // The parser and `isColumnHeadingLine` must agree on which lines are column headings:
  // index.ts takes line numbers from one and columns from the other. If they differ an index
  // is `undefined`, and slicing there writes the whole file twice with HTTP 200. The fixtures
  // hold characters that regexes treat differently.
  //
  // The expected id is given per case, since "equally many" would also hold for a parser that
  // made every heading Backlog. The plain form matches the name exactly, the emoji form as a
  // prefix, so a plain name with text after it is a column of its own.
  for (const [heading, expected, expectedId] of [
    ['## 📋 Backlog', 2, 'backlog'],
    ['## 📋 Backlog\u000Dtail', 2, 'backlog'],
    ['## 📋 Backlog\u2028tail', 2, 'backlog'],
    ['## 📋 Backlog with following text', 2, 'backlog'],
    ['## Backlog', 2, 'backlog'],
    ['## Backlog\u000Dtail', 2, 'backlog-tail'],
    ['## Backlog\u2028tail', 2, 'backlog-tail'],
    ['## Backlog with following text', 2, 'backlog-with-following-text'],
  ] as [string, number, string][]) {
    const src = ['# P', '', heading, '### Card A', 'text', '', '## ✅ Done', ''].join('\n');
    const parsed = parsePlan(src);
    const idx = src.split('\n').filter(l => isColumnHeadingLine(l)).length;
    if (parsed.columns.length !== idx) {
      console.log(`PARSE DIFF  the parser and isColumnHeadingLine disagree on ${JSON.stringify(heading)}`
        + ` (parser ${parsed.columns.length}, line index ${idx}), so a column write would double the file`);
      exitCode = 1;
    }
    // CONTROL: if both were zero, "equally many" would hold for the wrong reason.
    if (parsed.columns.length !== expected) {
      console.log(`PARSE DIFF  CONTROL: ${JSON.stringify(heading)} gave ${parsed.columns.length} columns, expected ${expected}`);
      exitCode = 1;
    }
    if (parsed.columns[0]?.id !== expectedId) {
      console.log(`PARSE DIFF  ${JSON.stringify(heading)} gave the column ${parsed.columns[0]?.id}, expected ${expectedId}`);
      exitCode = 1;
    }
  }

  // A `## ` heading with a name that is not built in is a column of its own, and both must
  // count it. `## 💡 Ideas` has the emoji of Discovery but not the name, and `##
  // Done-criteria` only starts with a built-in name: neither is the built-in column.
  for (const [own, expectedId] of [['## 💡 Ideas', 'ideas'], ['## Ideas', 'ideas'], ['## Done-criteria', 'done-criteria']]) {
    const src = ['# P', '', '## Backlog', '### Card A', 'text', '',
      own, '- an idea', '', '## Done', ''].join('\n');
    const parsed = parsePlan(src);
    const idx = src.split('\n').filter(l => isColumnHeadingLine(l)).length;
    if (parsed.columns.length !== idx) {
      console.log(`PARSE DIFF  the ## heading ${JSON.stringify(own)} is counted differently by the parser (${parsed.columns.length}) and the line index (${idx})`);
      exitCode = 1;
    }
    const ids = parsed.columns.map(c => c.id).join(',');
    if (ids !== `backlog,${expectedId},done`) {
      console.log(`PARSE DIFF  the ## heading ${JSON.stringify(own)} gave the columns ${ids}, expected backlog,${expectedId},done`);
      exitCode = 1;
    }
    // The text under the heading follows with the new column, and the file is byte-exact.
    const out = serializePlan(parsed, parsed.columns.map(k => ({ id: k.id, cards: k.cards.map(x => ({ id: x.id })) })));
    if (parsed.columns[1]?.preamble !== '- an idea\n' || out !== src) {
      console.log(`PARSE DIFF  the ## heading ${JSON.stringify(own)}: the text under it is not kept byte for byte`);
      exitCode = 1;
    }
  }

  // A file with both forms, as after half a hand edit. Heading lines are written back word for
  // word and no form is normalised.
  {
    const src = ['# P', '', 'Last updated: 2026-08-02', '', '---', '',
      '## 📋 Backlog', '', '### Card A', 'text', '- **Id:** a', '',
      '## Doing', '', '### Card B', 'text', '- **Id:** b', '', '---', '',
      '## 👀 Review', '', '## done', '', '### Card C', 'text', '- **Id:** c', ''].join('\n');
    const p = parsePlan(src);
    const ids = p.columns.map(c => c.id).join(',');
    if (ids !== 'backlog,doing,review,done') {
      console.log(`PARSE DIFF  mixed file: the columns became ${ids}`); exitCode = 1;
    }
    const out = serializePlan(p, p.columns.map(c => ({ id: c.id, cards: c.cards.map(k => ({ id: k.id })) })));
    if (out !== src) {
      console.log('ROUNDTRIP DIFF  a mixed file (emoji and plain form) does not make a byte-exact round trip'); exitCode = 1;
    }
  }

  // CONTROL: an ordinary LF file parses as before, or the checks above could pass because the
  // parser throws on everything.
  const lf = ['# P', '', '## 📋 Backlog', '### Ordinary card', 'text', '- **Type:** bug', ''].join('\n');
  try {
    const pl = parsePlan(lf);
    if (pl.columns[0].cards.length !== 1 || pl.columns[0].cards[0].title !== 'Ordinary card') {
      console.log('PARSE DIFF  CONTROL: an LF file does not parse as before'); exitCode = 1;
    }
  } catch (e) {
    console.log(`PARSE DIFF  CONTROL: an LF file threw ${e.message}`); exitCode = 1;
  }
}

// ── Writing below an unfinished HTML comment ──
// Reading skips what is inside a comment, and writing must do the same: a field line placed
// below an unfinished `<!--` reaches the disk and is never read. Both sides share
// `commentMask`. The assertions read the file again; that the line is in the file says
// nothing.
{
  const moveToDoing = (cardLines) => {
    const src = ['# P', '', '## 📋 Backlog', ...cardLines, '', '## 🚀 Doing', ''].join('\n');
    const parsed = parsePlan(src);
    const card = parsed.columns[0].cards[0];
    const out = serializePlan(parsed, [
      { id: 'backlog', cards: [] },
      { id: 'doing', cards: [{ id: card.id }] },
    ]);
    const reread = parsePlan(out);
    return { out, before: card, card: reread.columns.find(c => c.id === 'doing').cards[0] };
  };
  const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

  // Case 1: readable fields before the unfinished comment, whose last field line would attract
  // the new one.
  const f1 = moveToDoing([
    '### Card with forgotten comment', 'description',
    '- **Added:** 2026-08-01',
    '<!-- note that was never closed',
    '- **Planned:** 2020-01-02',
  ]);
  // Case 2: every field is inside the comment. There is no readable one to go after, and "last
  // in the block" would be inside it too.
  const f2 = moveToDoing([
    '### Card without readable metadata', 'description',
    '<!-- forgotten',
    '- **Added:** 2026-08-01',
  ]);
  // CONTROL: a closed comment changes nothing, or cases 1 and 2 could pass because the line
  // always goes first in the block.
  const k1 = moveToDoing([
    '### Card with closed comment', 'description',
    '<!-- closed -->',
    '- **Added:** 2026-08-01',
  ]);

  const raw = ['### D', 'text', '- **Added:** 2026-08-01', '<!-- forgotten', '- **Size:** XL', ''].join('\n');
  const afterEnsure = ensureMetadataInRaw(raw, 'Size', 'S');
  const afterRemove = removeMetadataInRaw(raw, 'Size');

  // The closing line counts as comment too. When `-->` is on the same line as a field name,
  // rewriting that line would delete the end of the comment and hide every field after it.
  const closingOnFieldLine = ['### D', 'text', '<!--', '- **Size:** XL -->', '- **Added:** 2026-08-01', ''].join('\n');
  const afterClosing = ensureMetadataInRaw(closingOnFieldLine, 'Size', 'S');

  // An unchanged file with an unfinished comment is still written byte for byte: the guard is
  // only for writes.
  const untouched = ['# P', '', '## 📋 Backlog', '### K', 'text', '- **Added:** 2026-08-01', '<!-- forgotten', 'mer text', ''].join('\n');
  const untouchedParsed = parsePlan(untouched);
  const untouchedOut = serializePlan(untouchedParsed, untouchedParsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) })));

  // Reading looks at the lines below the heading, writing at the whole card with it. An
  // unfinished `<!--` in the title would then hide the whole card from writing but not from
  // reading, and Started would land above the heading.
  const titleComment = moveToDoing([
    '### Card with <!-- in the title', 'description',
    '- **Added:** 2026-08-01', '- **Type:** bug',
  ]);
  const titleRaw = ['### Card with <!-- in the title', 'description', '- **Added:** 2026-08-01', '- **Type:** bug', ''].join('\n');

  // The markers in the middle of a line, which the fixtures above do not have.
  const middleOnTheLine = ensureMetadataInRaw(
    ['### K', 'text <!-- unsure, check', '- **Size:** XL', ''].join('\n'), 'Type', 'bug');
  const closingMiddle = ensureMetadataInRaw(
    ['### K', 'text', '<!-- start', 'end --> and more text', '- **Added:** 2026-08-01', ''].join('\n'), 'Type', 'bug');

  // The whole body is inside the comment, which opens on the first line below the heading.
  // Only then does the search upwards reach the heading line, and the new line must still land
  // inside the card.
  //
  // Tested on `ensureMetadataInRaw` directly: a card without readable fields is parsed as a
  // heading, and moves deliberately add no fields to headings. A field edit is the way here.
  const allDeadZone = ensureMetadataInRaw(
    ['### Card entirely in a dead zone', '<!-- everything from here is commented out', '- **Added:** 2026-08-01', ''].join('\n'),
    'Type', 'bug');

  const checks = [
    [allDeadZone.indexOf('- **Type:**') > allDeadZone.indexOf('### Card entirely in a dead zone'),
      'a card whose whole body is inside the comment: the field still lands inside the card, not before ###'],
    [isDate(titleComment.card.started),
      'an unfinished comment in the title: Started is readable after a move'],
    [titleComment.out.indexOf('- **Started:**') > titleComment.out.indexOf('### Card with'),
      'Started lands inside the card, not before the ### line'],
    [!/^- \*\*Type:\*\*/m.test(removeMetadataInRaw(titleRaw, 'Type')),
      'removeMetadataInRaw works on a card with a comment in the title'],
    // `<!--` in the middle of a line opens the comment, so a write must land before it.
    [middleOnTheLine.indexOf('- **Type:**') < middleOnTheLine.indexOf('- **Size:**'),
      '`<!--` in the middle of a line opens the comment (not only first on the line)'],
    // `-->` in the middle of a line closes it: Added after it is readable, so Type goes to its
    // canonical place before that, not above the comment.
    [closingMiddle.indexOf('- **Type:**') > closingMiddle.indexOf('end -->'),
      '`-->` in the middle of a line closes the comment (not only last on the line)'],
    // Reading: a Planned inside the comment must not count, or the card would show up as
    // overdue on a date nobody can see.
    [f1.before.planned === null, 'fields inside the comment are not read as the card\'s'],
    [!f1.before.description.includes('was never closed'), 'text inside the comment does not end up in the description'],
    [k1.before.added === '2026-08-01', 'CONTROL: fields after a closed comment are still read'],
    [isDate(f1.card.started), 'Started is readable after a move when the card has an unfinished comment'],
    [f1.out.includes('- **Planned:** 2020-01-02'), 'the line inside the comment is left untouched'],
    [f1.out.indexOf('- **Started:**') < f1.out.indexOf('<!--'), 'Started lands before the comment, not in it'],
    [isDate(f2.card.started), 'Started is readable also when every field is inside the comment'],
    [f2.out.includes('- **Added:** 2026-08-01'), 'fields inside the comment are left untouched'],
    [isDate(k1.card.started), 'CONTROL: a closed comment, Started is still readable'],
    [k1.out.indexOf('- **Started:**') > k1.out.indexOf('-->'), 'CONTROL: a closed comment, Started lands after it as before'],
    // The key is only inside the comment, where a replacement would be invisible: add a
    // readable line and leave the comment alone.
    [/^- \*\*Size:\*\* S$/m.test(afterEnsure), 'ensureMetadataInRaw writes a readable line when the key is only inside the comment'],
    [afterEnsure.includes('- **Size:** XL'), 'ensureMetadataInRaw does not touch the copy of the key inside the comment'],
    [afterEnsure.indexOf('- **Size:** S') < afterEnsure.indexOf('<!--'), 'the readable line lands before the comment'],
    [afterClosing.includes('- **Size:** XL -->'), 'a field line that holds the end of the comment is not rewritten'],
    [/^- \*\*Size:\*\* S$/m.test(afterClosing), 'a readable Size is added instead'],
    [afterRemove.includes('- **Size:** XL'), 'removeMetadataInRaw does not delete text inside the comment'],
    [!/^- \*\*Added:\*\*/m.test(removeMetadataInRaw(raw, 'Added')), 'CONTROL: removeMetadataInRaw still deletes readable lines'],
    [untouchedOut === untouched, 'CONTROL: an unchanged file with an unfinished comment makes a byte-exact round trip'],
  ];
  for (const [ok, what] of checks) {
    if (!ok) { console.log(`COMMENT DIFF  ${what}`); exitCode = 1; }
  }
}

// ── New fields go to their canonical place ──
// Added, Planned, Started, Completed. At the same time an existing file in another order must
// still be written back byte for byte: the parser never normalises the order when reading.
{
  const keys = raw => raw.split('\n')
    .map(l => l.match(/^-\s+\*\*([^:*]+):\*\*/))
    .filter(Boolean).map(m => m[1]);

  const startedComment = ['### K', 'text', '- **Type:** bug', '- **Added:** 2026-08-01', '- **Started:** 2026-08-06', ''].join('\n');

  // A file that already has Started before Planned is written unchanged.
  const misordered = [
    '# P', '', '## 📋 Backlog',
    '### Old card', 'text',
    '- **Added:** 2026-08-01',
    '- **Started:** 2026-08-02',
    '- **Planned:** 2026-08-19',
    '',
  ].join('\n');
  const wrongParsed = parsePlan(misordered);
  const wrongOut = serializePlan(wrongParsed, wrongParsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) })));

  const checks = [
    [JSON.stringify(keys(ensureMetadataInRaw(startedComment, 'Planned', '2026-08-19')))
      === JSON.stringify(['Type', 'Added', 'Planned', 'Started']),
      'Planned is inserted before Started, not appended last'],
    [JSON.stringify(keys(ensureMetadataInRaw(startedComment, 'Value', 'high')))
      === JSON.stringify(['Value', 'Type', 'Added', 'Started']),
      'a field that is first in the order lands on top, not last'],
    [JSON.stringify(keys(ensureMetadataInRaw(startedComment, 'Completed', '2026-08-07')))
      === JSON.stringify(['Type', 'Added', 'Started', 'Completed']),
      'a field that is last in the order still lands last'],
    // Unknown keys sort last; without that rule they would go first.
    [JSON.stringify(keys(ensureMetadataInRaw(startedComment, 'Key that does not exist', 'x')))
      === JSON.stringify(['Type', 'Added', 'Started', 'Key that does not exist']),
      'an unknown key is sorted last, not first'],
    // An unknown key near the top must not act as a barrier. "Unknown is last" is right for
    // placing the key itself, but used as a barrier it would send Completed to the very top.
    [JSON.stringify(keys(ensureMetadataInRaw(
      ['### K', 'text', '- **Prioritet:** medel', '- **Type:** story', '- **Added:** 2026-05-04', '- **Started:** 2026-07-25', ''].join('\n'),
      'Completed', '2026-08-06')))
      === JSON.stringify(['Prioritet', 'Type', 'Added', 'Started', 'Completed']),
      'an unknown key first in the card does not block, Completed lands last and not on top'],
    // The same with an insertion in the middle: Planned still goes between Added and Started.
    [JSON.stringify(keys(ensureMetadataInRaw(
      ['### K', 'text', '- **Prioritet:** medel', '- **Added:** 2026-05-04', '- **Started:** 2026-07-25', ''].join('\n'),
      'Planned', '2026-08-19')))
      === JSON.stringify(['Prioritet', 'Added', 'Planned', 'Started']),
      'an unknown key first does not block an insertion in the middle either'],
    // Two unknown keys have the same rank. The new one goes after the existing one.
    [JSON.stringify(keys(ensureMetadataInRaw(
      ['### K', 'text', '- **Added:** 2026-08-01', '- **Own A:** 1', ''].join('\n'), 'Own B', '2')))
      === JSON.stringify(['Added', 'Own A', 'Own B']),
      'a new unknown key lands after an existing unknown one, not before'],
    // Updating an existing field never moves its line. The fixture is in another order on
    // purpose: in a card in canonical order "update in place" and "delete and insert" give the
    // same answer.
    [JSON.stringify(keys(ensureMetadataInRaw(
      ['### K', 'text', '- **Added:** 2026-08-01', '- **Started:** 2026-08-02', '- **Planned:** 2026-08-19', ''].join('\n'),
      'Started', '2026-08-07')))
      === JSON.stringify(['Added', 'Started', 'Planned']),
      'an existing field is updated in place, also when the card has another order'],
    [wrongOut === misordered,
      'CONTROL: a file with Started before Planned makes a byte-exact round trip (not normalised when read)'],
  ];
  for (const [ok, what] of checks) {
    if (!ok) { console.log(`ORDER DIFF  ${what}`); exitCode = 1; }
  }
}

// ── Field names and values: Swedish is read, English is written ──
// Checked against literal expected texts, neither `translateLine` above, which is simpler than
// the rule, nor the server's table. What must not change matters just as much: lines in an
// HTML comment, near misses (wrong bullet, wrong case), the legacy name `Prioritet`, values
// with more text or another case, and text outside cards.
{
  const write = p => serializePlan(p, p.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) })));
  const theCard = (p, title) => p.columns.flatMap(c => c.cards).find(c => c.title === title);
  const checks = [];

  // Each pair: [the line in the Swedish file, the same line as it should be written].
  const swedishFile = [
    ['# P', '# P'],
    ['', ''],
    ['- **Typ:** text in the header, no card', '- **Typ:** text in the header, no card'],
    ['', ''],
    ['## Backlog', '## Backlog'],
    ['- **Värde:** hög', '- **Värde:** hög'],                       // the column's opening text
    ['', ''],
    ['### All fields', '### All fields'],
    ['Body.', 'Body.'],
    ['- **Värde:** hög', '- **Value:** high'],
    ['- **Storlek:** M', '- **Size:** M'],
    ['- **Typ:** bug', '- **Type:** bug'],
    ['- **Tilldelad:** människa', '- **Assigned:** human'],
    ['- **Tillagd:** 2026-01-01', '- **Added:** 2026-01-01'],
    ['- **Planerad:** 2026-02-01', '- **Planned:** 2026-02-01'],
    ['- **Startad:** 2026-01-02', '- **Started:** 2026-01-02'],
    ['- **Klar:** 2026-01-03', '- **Completed:** 2026-01-03'],
    ['- **Paused since:** 2026-01-04', '- **Paused since:** 2026-01-04'],   // a key of one's own
    ['- **Id:** a', '- **Id:** a'],
    ['', ''],
    ['### Medium and low words', '### Medium and low words'],
    ['Body.', 'Body.'],
    ['- **Värde:** medel', '- **Value:** medium'],
    ['- **Tilldelad:** code', '- **Assigned:** code'],
    ['- **Id:** b', '- **Id:** b'],
    ['', ''],
    ['### Low word', '### Low word'],
    ['Body.', 'Body.'],
    ['- **Värde:** låg', '- **Value:** low'],
    ['- **Id:** c', '- **Id:** c'],
    ['', ''],
    // A value is replaced only when it is exactly a lower-case Swedish word. The key is
    // replaced anyway.
    ['### Uppercase value', '### Uppercase value'],
    ['Body.', 'Body.'],
    ['- **Värde:** Hög', '- **Value:** Hög'],
    ['- **Tilldelad:** Människa', '- **Assigned:** Människa'],
    ['- **Id:** d', '- **Id:** d'],
    ['', ''],
    ['### Value with explanation', '### Value with explanation'],
    ['Body.', 'Body.'],
    ['- **Värde:** hög (see below)', '- **Value:** hög (see below)'],
    ['- **Id:** e', '- **Id:** e'],
    ['', ''],
    // An English key with a Swedish value word, a half-rewritten line: the word is replaced.
    ['### English key, Swedish word', '### English key, Swedish word'],
    ['Body.', 'Body.'],
    ['- **Value:** låg', '- **Value:** low'],
    ['- **Assigned:** människa', '- **Assigned:** human'],
    ['- **Id:** r', '- **Id:** r'],
    ['', ''],
    // Value words in a field that has none are left alone.
    ['### The word on the wrong field', '### The word on the wrong field'],
    ['Body.', 'Body.'],
    ['- **Typ:** hög', '- **Type:** hög'],
    ['- **Storlek:** människa', '- **Size:** människa'],
    ['- **Id:** f', '- **Id:** f'],
    ['', ''],
    // Values that are names on Object.prototype: the lookup in the table must not answer for
    // them, or the parser throws on the whole file.
    ['### The object\'s word', '### The object\'s word'],
    ['Body.', 'Body.'],
    ['- **Värde:** constructor', '- **Value:** constructor'],
    ['- **Tilldelad:** __proto__', '- **Assigned:** __proto__'],
    ['- **Id:** s', '- **Id:** s'],
    ['', ''],
    ['### More own word', '### More own word'],
    ['Body.', 'Body.'],
    ['- **Värde:** toString', '- **Value:** toString'],
    ['- **Tilldelad:** hasOwnProperty', '- **Assigned:** hasOwnProperty'],
    ['- **Id:** t', '- **Id:** t'],
    ['', ''],
    // Spaces are kept byte for byte; the key is trimmed as the parser does.
    ['### Whitespace', '### Whitespace'],
    ['Body.', 'Body.'],
    ['  -   **Typ :**   bug  ', '  -   **Type :**   bug  '],
    ['- **Värde:**hög', '- **Value:**high'],
    ['- **Tilldelad:** människa   ', '- **Assigned:** human   '],
    ['- **Id:** g', '- **Id:** g'],
    ['', ''],
    ['### Closed comment', '### Closed comment'],
    ['Body.', 'Body.'],
    ['<!--', '<!--'],
    ['- **Typ:** story', '- **Typ:** story'],
    ['- **Värde:** hög -->', '- **Värde:** hög -->'],
    ['- **Typ:** task <!-- on the same line -->', '- **Typ:** task <!-- on the same line -->'],
    ['- **Tillagd:** 2026-01-05', '- **Added:** 2026-01-05'],
    ['- **Id:** h', '- **Id:** h'],
    ['', ''],
    // Near misses are not changed (they give a warning with the English name).
    ['### Almost a field', '### Almost a field'],
    ['Body.', 'Body.'],
    ['* **Typ:** bug', '* **Typ:** bug'],
    ['- **typ:** bug', '- **typ:** bug'],
    ['- **Tillagd:** 2026-01-06', '- **Added:** 2026-01-06'],
    ['- **Id:** i', '- **Id:** i'],
    ['', ''],
    // The legacy name stays, also with a Swedish value word.
    ['### Only Prioritet', '### Only Prioritet'],
    ['Body.', 'Body.'],
    ['- **Prioritet:** hög', '- **Prioritet:** hög'],
    ['- **Id:** j', '- **Id:** j'],
    ['', ''],
    ['### Prioritet and Värde', '### Prioritet and Värde'],
    ['Body.', 'Body.'],
    ['- **Prioritet:** låg', '- **Prioritet:** låg'],
    ['- **Värde:** medel', '- **Value:** medium'],
    ['- **Id:** k', '- **Id:** k'],
    ['', ''],
    // A heading with only an Id stays a heading.
    ['### Section', '### Section'],
    ['- **Id:** h:section', '- **Id:** h:section'],
    ['', ''],
    // The same field in both languages: both lines become English, with a warning.
    ['### Typ and Type', '### Typ and Type'],
    ['Body.', 'Body.'],
    ['- **Typ:** bug', '- **Type:** bug'],
    ['- **Type:** story', '- **Type:** story'],
    ['- **Id:** l', '- **Id:** l'],
    ['', ''],
    // `<!--` in the title opens no comment.
    ['### Title with <!-- in it', '### Title with <!-- in it'],
    ['Body.', 'Body.'],
    ['- **Typ:** bug', '- **Type:** bug'],
    ['- **Id:** q', '- **Id:** q'],
    ['', ''],
    ['## Doing', '## Doing'],
    ['', ''],
    ['### Begun', '### Begun'],
    ['Body.', 'Body.'],
    ['- **Tillagd:** 2026-01-07', '- **Added:** 2026-01-07'],
    ['- **Startad:** 2026-01-08', '- **Started:** 2026-01-08'],
    ['- **Id:** m', '- **Id:** m'],
    ['', ''],
    ['## Done', '## Done'],
    ['', ''],
    ['### Finished', '### Finished'],
    ['Body.', 'Body.'],
    ['- **Tillagd:** 2026-01-09', '- **Added:** 2026-01-09'],
    ['- **Klar:** 2026-01-10', '- **Completed:** 2026-01-10'],
    ['- **Id:** n', '- **Id:** n'],
    ['', ''],
    // An unfinished comment last in the file: nothing after it is touched.
    ['### Unfinished comment', '### Unfinished comment'],
    ['Body.', 'Body.'],
    ['- **Typ:** task', '- **Type:** task'],
    ['<!-- forgotten', '<!-- forgotten'],
    ['- **Värde:** hög', '- **Värde:** hög'],
    ['- **Id:** o', '- **Id:** o'],
    ['', ''],
  ];
  const swedish = swedishFile.map(r => r[0]).join('\n');
  const english = swedishFile.map(r => r[1]).join('\n');

  const p = parsePlan(swedish);
  const out = write(p);
  checks.push([out === english, 'Swedish file: every field line is written in English and every other line is untouched (line by line)']);
  if (out !== english) {
    const a = out.split('\n'); const b = english.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] !== b[i]) { console.log(`  line ${i + 1}: got ${JSON.stringify(a[i])}, expected ${JSON.stringify(b[i])}`); }
    }
  }
  checks.push([out.split('\n').length === swedish.split('\n').length, 'Swedish file: the same number of lines']);
  const p2 = parsePlan(out);
  checks.push([write(p2) === out, 'Swedish file: the second write changes nothing (the fixed point)']);
  // CONTROL: the fixture really has lines that change, or a parser that does nothing would
  // pass.
  checks.push([swedish !== english && swedishFile.filter(r => r[0] !== r[1]).length > 20, 'CONTROL: the fixture has lines that should change']);

  // An English file is byte-exact.
  const pe = parsePlan(english);
  checks.push([write(pe) === english, 'an English file makes a byte-exact round trip']);

  // The model: the same cards from the Swedish and the English file.
  const model = pl => pl.columns.map(c => [c.id, c.cards.map(k => [k.id, k.title, k.description, k.markdown, k.isHeader,
    k.priority, k.size, k.type, k.assigned, k.added, k.planned, k.started, k.done, k.metadata, k.warnings, k.raw])]);
  checks.push([JSON.stringify(model(p)) === JSON.stringify(model(pe)), 'the Swedish and the English file give the same model, card by card']);

  const all = theCard(p, 'All fields');
  checks.push([JSON.stringify([all.priority, all.size, all.type, all.assigned, all.added, all.planned, all.started, all.done])
    === JSON.stringify(['high', 'M', 'bug', 'human', '2026-01-01', '2026-02-01', '2026-01-02', '2026-01-03']),
    'Swedish file: all eight fields are read, with English value words']);
  checks.push([JSON.stringify(Object.keys(all.metadata))
    === JSON.stringify(['Value', 'Size', 'Type', 'Assigned', 'Added', 'Planned', 'Started', 'Completed', 'Paused since', 'Id']),
    'Swedish file: metadata has English keys, the key of one\'s own untouched']);
  checks.push([all.warnings.length === 0, 'Swedish file: a correct Swedish card gives no warnings']);
  checks.push([JSON.stringify([theCard(p, 'Medium and low words').priority, theCard(p, 'Low word').priority]) === JSON.stringify(['medium', 'low']),
    'medel and låg are read as medium and low']);

  // A capitalised value: the model gives the English word, the line keeps its own.
  const upperCase = theCard(p, 'Uppercase value');
  checks.push([upperCase.priority === 'high' && upperCase.assigned === 'human' && upperCase.warnings.length === 0,
    'Hög and Människa: the model gives high and human without a warning']);
  checks.push([upperCase.metadata.Value === 'Hög' && upperCase.metadata.Assigned === 'Människa', 'Hög and Människa: the raw value stays in metadata']);
  // A value with more text: the raw value, and a warning that suggests the English word.
  const explained = theCard(p, 'Value with explanation');
  checks.push([explained.priority === 'hög (see below)', 'hög (see below): the model gives the raw value']);
  checks.push([JSON.stringify(explained.warningCodes) === JSON.stringify([{ code: 'warn-value-extra', params: { value: 'hög (see below)', word: 'high' } }]),
    'hög (see below): the warning suggests high']);
  const wrongField = theCard(p, 'The word on the wrong field');
  checks.push([wrongField.type === 'hög' && wrongField.size === 'människa', 'value words on Type and Size are not translated']);
  const own = [theCard(p, 'The object\'s word'), theCard(p, 'More own word')];
  checks.push([JSON.stringify(own.map(k => [k.priority, k.assigned])) === JSON.stringify([['constructor', '__proto__'], ['toString', 'hasownproperty']]),
    'names on Object.prototype as a value: the model gives text, and an assignee that can be an id in lower case']);
  checks.push([own.map(k => k.warningCodes.map(w => w.code).join()).join(' | ') === 'warn-value,warn-assigned | warn-value',
    'names on Object.prototype as a value: they give a warning, except for an assignee that can be an id']);
  const blank = theCard(p, 'Whitespace');
  checks.push([blank.type === 'bug' && blank.priority === 'high' && blank.assigned === 'human',
    'spaces around key and value: the fields are read']);
  const closed = theCard(p, 'Closed comment');
  checks.push([closed.type === null && closed.priority === null && closed.added === '2026-01-05',
    'closed comment: the lines in it are not read, the line after it is']);
  const almost = theCard(p, 'Almost a field');
  checks.push([almost.type === null && almost.warnings.every(w => w.includes('- **Type:**'))
    && almost.warningCodes.map(w => w.code).sort().join() === 'warn-field-bullet,warn-field-spelling',
    'near misses: not read, and both warnings name the English field']);
  const onlyPrio = theCard(p, 'Only Prioritet');
  checks.push([onlyPrio.priority === 'high' && onlyPrio.warnings.length === 0, 'Prioritet without Value: read as the value, with the English word']);
  // A change of title only touches the heading line.
  const rewritten = setTitleInRaw(onlyPrio.raw, 'New title');
  checks.push([rewritten === onlyPrio.raw.replace('### Only Prioritet', '### New title') && rewritten.includes('- **Prioritet:**'),
    'Prioritet without Value: a change of title does not touch the Prioritet line']);
  checks.push([theCard(p, 'Prioritet and Värde').priority === 'medium', 'Prioritet with Value: Value wins']);
  const section = theCard(p, 'Section');
  checks.push([section.isHeader === true && section.id === 'h:section', 'a heading with only an Id stays a heading']);
  const both = theCard(p, 'Typ and Type');
  checks.push([both.type === 'story', 'Typ and Type on one card: the last line is read']);
  checks.push([JSON.stringify(both.warningCodes) === JSON.stringify([{ code: 'warn-field-lines', params: { field: 'Type', count: 2 } }]),
    'Typ and Type on one card: a warning about a duplicate field']);
  // CONTROL: a key of one's own twice is prose and gives no warning.
  const freeDuplicate = parsePlan(['## Backlog', '### K', 'Body.', '- **Typ:** bug', '- **Delivered:** a', '- **Delivered:** b', ''].join('\n')).columns[0].cards[0];
  checks.push([freeDuplicate.warnings.length === 0, 'CONTROL: a key of one\'s own on two lines gives no warning']);
  checks.push([theCard(p, 'Title with <!-- in it').type === 'bug', 'a comment start in the title: the field below is read']);
  const unfinished = theCard(p, 'Unfinished comment');
  checks.push([unfinished.type === 'task' && unfinished.priority === null, 'unfinished comment: the field before it is read, the one inside is not']);

  // The side effects of a move write English only, which is enough since the raw text is
  // already English. A card with `Startad` gets no second line in Doing.
  const move = (title, from, to) => {
    const k = theCard(p, title);
    const states = p.columns.map(c => ({
      id: c.id,
      cards: [...c.cards.filter(x => x.id !== k.id).map(x => ({ id: x.id })), ...(c.id === to ? [{ id: k.id }] : [])],
    }));
    const text = serializePlan(p, states);
    return { text, card: theCard(parsePlan(text), title) };
  };
  const toBacklog = move('Begun', 'doing', 'backlog');
  const p3 = parsePlan(toBacklog.text);
  const k3 = theCard(p3, 'Begun');
  const returned = serializePlan(p3, p3.columns.map(c => ({
    id: c.id,
    cards: [...c.cards.filter(x => x.id !== k3.id).map(x => ({ id: x.id })), ...(c.id === 'doing' ? [{ id: k3.id }] : [])],
  })));
  const returnedCard = theCard(parsePlan(returned), 'Begun');
  checks.push([returnedCard.started === '2026-01-08' && returnedCard.raw.split('\n').filter(l => /Start/.test(l)).length === 1,
    'a move to Doing of a card with Startad: the date stays and no second line is written']);
  const fromDone = move('Finished', 'done', 'backlog');
  checks.push([fromDone.card.done === null && !/Klar|Completed/.test(fromDone.card.raw) && fromDone.card.added === '2026-01-09',
    'a move out of Done removes the date, also when the file had Klar']);
  const toDone = move('Begun', 'doing', 'done');
  checks.push([/^- \*\*Completed:\*\* \d{4}-\d{2}-\d{2}$/m.test(toDone.card.raw) && !/Klar/.test(toDone.card.raw),
    'a move to Done adds Completed']);

  // A field set on a Swedish card replaces the translated line.
  const withType = ensureMetadataInRaw(all.raw, 'Type', 'task');
  checks.push([withType.split('\n').filter(l => /\*\*(Typ|Type):\*\*/.test(l)).join('|') === '- **Type:** task',
    'a field set on a card from a Swedish file replaces the line, no duplicate']);

  // A CRLF file with Swedish fields is migrated to LF and English in one write.
  checks.push([write(parsePlan(swedish.split('\n').join('\u000D\n'))) === english, 'a CRLF file with Swedish fields is written as LF and English']);

  for (const [text, what] of [
    ['# P\n\n## Backlog\n', 'a file without cards'],
    ['# P\n\n## Backlog\n\n### Heading\n\n### Card\nOnly text.\n', 'a file without field lines'],
  ]) {
    checks.push([write(parsePlan(text)) === text, `${what} makes a byte-exact round trip`]);
  }

  for (const [ok, what] of checks) {
    if (!ok) { console.log(`FIELD DIFF  ${what}`); exitCode = 1; }
  }
}

// ── Stored card ids (`- **Id:**`) ──
// A stored id wins over the derived one, an Id line does not count when headings are told from
// cards, and a file without Id lines gets the ids it always had, except where two cards would
// share one. Looked up through the parser: a degraded heading has the same heading line.
{
  const card = (text) => parsePlan(text).columns.flatMap(c => c.cards);
  const cardAt = (text, title) => card(text).find(c => c.title === title);
  const identity = p => p.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));

  const migrated = [
    '# P', '', '## 📋 Backlog', '',
    '### Ideas', '- **Id:** h:ideas', '',
    '### Card with id', 'text', '- **Added:** 2026-08-01', '- **Id:** 2026-08-01:old-title', '',
    '### Ideas-list', '- an idea', '- one more', '- **Id:** h:ideas-list', '',
    '#### Subcard', '- **Id:** 9d0c2f3e-1111-4aaa-8bbb-000000000001', '',
    '## ✅ Done', '',
  ].join('\n');
  const unmigrated = [
    '# P', '', '## 📋 Backlog', '',
    '### Fix x', '- **Added:** 2026-08-01', '',
    '### Fix x', '- **Added:** 2026-08-01', '',
    '### Legacy without date', 'text', '',
    '### Ideas', '',
    '### Ideas', '',
    '## ✅ Done', '',
  ].join('\n');
  // A handwritten card before a stored id that equals its derived one: the stored id wins, the
  // handwritten card gets the suffix.
  const collision = [
    '# P', '', '## 📋 Backlog', '',
    '### Fix x', '- **Added:** 2026-08-01', '',
    '### Renamed after the migration', '- **Added:** 2026-08-01', '- **Id:** 2026-08-01:fix-x', '',
    '## ✅ Done', '',
  ].join('\n');
  const duplicate = [
    '# P', '', '## 📋 Backlog', '',
    '### Original', '- **Id:** shared-id', '',
    '### Copy', '- **Id:** shared-id', '',
    '## ✅ Done', '',
  ].join('\n');
  // Three cards without ids, where the third one's derived id is the same string as the second
  // one's with its suffix (`…:fix-x-2`). With one id for both, serializePlan would write one
  // card's text twice and lose the other's.
  const sameDerived = (titles: string[]) => [
    '# P', '', '## 📋 Backlog', '',
    ...titles.flatMap((t, i) => [`### ${t}`, `body ${i}`, '- **Added:** 2026-01-01', '']),
    '## ✅ Done', '',
  ].join('\n');
  const collisionSuffix = sameDerived(['Fix x', 'Fix x', 'Fix x 2']);
  const collisionSuffixReversed = sameDerived(['Fix x 2', 'Fix x', 'Fix x']);
  const collisionHeadings = ['# P', '', '## 📋 Backlog', '', '### Ideas', '', '### Ideas', '', '### Ideas 2', '', '## ✅ Done', ''].join('\n');
  const twoLines = ['# P', '', '## 📋 Backlog', '', '### K', '- **Id:** a', '- **Id:** b', '', '## ✅ Done', ''].join('\n');
  const nearMiss = ['# P', '', '## 📋 Backlog', '', '### K', '- **Added:** 2026-08-01', '- **id:** x', '', '## ✅ Done', ''].join('\n');

  const migParsed = parsePlan(migrated);
  const ideasHeading = cardAt(migrated, 'Ideas');
  const list = cardAt(migrated, 'Ideas-list');
  const again = card(unmigrated).map(c => c.id);
  const collisionCard = card(collision);
  const dupCard = card(duplicate);
  const withId = cardAt(migrated, 'Card with id');
  const rewritten = migrated.replace(withId.raw, setTitleInRaw(withId.raw, 'Entirely new title'));

  const checks = [
    [ideasHeading.isHeader === true && ideasHeading.id === 'h:ideas',
      'a ### with only an Id line is still a heading, with the stored id'],
    // A `###` with a bullet list is a card: the bullets are text. It keeps its stored id.
    [list.isHeader === false && list.id === 'h:ideas-list' && list.markdown !== null,
      'a ### with a list and an Id line is a card with the list as text, and keeps its stored id'],
    [cardAt(migrated, 'Subcard').isHeader === false,
      'CONTROL: a #### with an Id line is a card (headings are only ###)'],
    [withId.id === '2026-08-01:old-title',
      'a card with an Id line gets the stored id, not the derived one (the title does not match the id)'],
    [cardAt(rewritten, 'Entirely new title')?.id === '2026-08-01:old-title',
      'the id stays after a change of title'],
    [serializePlan(migParsed, identity(migParsed)) === migrated,
      'a file with Id lines makes a byte-exact round trip'],
    [JSON.stringify(again) === JSON.stringify([
      '2026-08-01:fix-x', '2026-08-01:fix-x-2', 'backlog:legacy:2:legacy-without-date', 'h:ideas', 'h:ideas-2']),
      `a file without Id lines gives the same derived ids as before ids were stored (got ${JSON.stringify(again)})`],
    [collisionCard[1].id === '2026-08-01:fix-x' && collisionCard[0].id === '2026-08-01:fix-x-2',
      `a stored id wins over the derived id of an earlier handwritten card (got ${JSON.stringify(collisionCard.map(c => c.id))})`],
    [dupCard[0].id === 'shared-id' && dupCard[1].id === 'shared-id-2'
      && dupCard.map(k => k.warningCodes.some(w => w.code === 'warn-id-duplicate')).join() === 'false,true',
      'a stored id twice: the first keeps it, the copy gets a suffix and a warning'],
    // The exact ids, not only "unique": the first two keep what they had, and only the third
    // gets a new one.
    [JSON.stringify(card(collisionSuffix).map(c => c.id)) === JSON.stringify([
      '2026-01-01:fix-x', '2026-01-01:fix-x-2', '2026-01-01:fix-x-2-2']),
      `a derived id that is already taken is skipped (got ${JSON.stringify(card(collisionSuffix).map(c => c.id))})`],
    [JSON.stringify(card(collisionSuffixReversed).map(c => c.id)) === JSON.stringify([
      '2026-01-01:fix-x-2', '2026-01-01:fix-x', '2026-01-01:fix-x-3']),
      `...also when the card with the suffix in its title comes first (got ${JSON.stringify(card(collisionSuffixReversed).map(c => c.id))})`],
    [JSON.stringify(card(collisionHeadings).map(c => c.id)) === JSON.stringify(['h:ideas', 'h:ideas-2', 'h:ideas-2-2']),
      `...and for headings (got ${JSON.stringify(card(collisionHeadings).map(c => c.id))})`],
    // On disk: a write without changes gives the file back.
    [[collisionSuffix, collisionSuffixReversed, collisionHeadings].every(t => serializePlan(parsePlan(t), identity(parsePlan(t))) === t),
      'three cards without ids whose derived ids coincide make a byte-exact round trip (no card overwrites another)'],
    [card(twoLines)[0].warningCodes.some(w => w.code === 'warn-id-lines' && w.params?.count === 2),
      'two Id lines on one card give a warning'],
    [card(nearMiss)[0].warnings.some(w => /"id"/.test(w)),
      'an id line in the wrong case gives the near-miss warning'],
    // Started from a column move goes before the Id line, as on a new card, and a change of
    // title afterwards touches no field line.
    [(() => {
      const before = '### K\n- **Type:** bug\n- **Added:** 2026-08-01\n- **Id:** x\n';
      const moved = ensureMetadataInRaw(before, 'Started', '2026-08-02');
      const theCard = cardAt(`# P\n\n## 🚀 Doing\n\n${moved}\n## ✅ Done\n`, 'K');
      return moved === '### K\n- **Type:** bug\n- **Added:** 2026-08-01\n- **Started:** 2026-08-02\n- **Id:** x\n'
        && setTitleInRaw(theCard.raw, 'K') === moved;
    })(), 'Started goes before the Id line, and a later rewrite changes no field lines'],
  ];
  for (const [ok, what] of checks) {
    if (!ok) { console.log(`ID DIFF  ${what}`); exitCode = 1; }
  }
}

// HTML sanitiser: a few cases against known ways to attack. The rest is in unit-test.ts.
const sanitizeCases = [
  { input: 'plain text', expect: 'plain text' },
  { input: '<strong>bold</strong>', expect: '<strong>bold</strong>' },
  { input: 'line1<br>line2', expect: 'line1<br>line2' },
  { input: 'line1<br/>line2', expect: 'line1<br>line2' },
  { input: '<script>alert(1)</script>safe', expect: 'safe' },
  { input: '<a href="evil">x</a>', expect: 'x' },
  { input: '<strong onclick="evil()">x</strong>', expect: '<strong>x</strong>' },
  { input: '<ul><li>a</li><li>b</li></ul>', expect: '<ul><li>a</li><li>b</li></ul>' },
  { input: 'multi\nline\ntext', expect: 'multi<br>line<br>text' },
  { input: '  <em> spaced </em>  ', expect: '<em> spaced </em>' }
];
// For tests: injects an impossible expected value, so this block is sure to report an error.
// unit-test.ts uses it to prove that the block runs although an earlier one has failed.
if (process.env.WAHSS_FORCE_SAN_FAIL) {
  sanitizeCases.push({ input: 'seam-test', expect: '\u0000NEVER-ALIKE' });
}
let sanFailed = 0;
for (const { input, expect } of sanitizeCases) {
  const got = sanitizeHtml(input);
  if (got !== expect) {
    sanFailed++;
    console.log(`SAN  DIFF  in=${JSON.stringify(input)}  expect=${JSON.stringify(expect)}  got=${JSON.stringify(got)}`);
  }
}
const disallowed = findDisallowedTags('<script>x</script><strong>y</strong><iframe>z</iframe>');
const disallowedOk = disallowed.includes('script') && disallowed.includes('iframe') && !disallowed.includes('strong');
if (!disallowedOk) {
  sanFailed++;
  console.log(`SAN  DIFF  findDisallowedTags returned ${JSON.stringify(disallowed)}`);
}
if (sanFailed) {
  console.log(`\n${sanFailed} sanitizer test(s) failed.`);
  exitCode = 1;
}
// Green. The last line gives both numbers on purpose: it is the one read as the conclusion,
// and "all N" would hide that only a part was measured.
if (exitCode) {
  // Red: say that every block ran, so the list above is complete. The names must follow when a
  // block is added.
  console.log('\nEvery block ran (roundtrip, parse guard, COMMENT, ORDER, FIELD, ID, sanitizer), so the errors above are the whole list.');
  process.exit(exitCode);
}
if (FILES.length === 0) {
  // "Nothing measured" is not the same as "a part measured" and must not read as a positive
  // result. It does not fail, but it says so.
  console.log(`\nNo registered PLAN.md made the round trip (0 of ${REGISTERED.length}), only the made-up plans (${samples.plans.length}) were tested. HTML-sanitizer OK.`);
} else {
  console.log(`\n${FILES.length} of ${REGISTERED.length} registered PLAN.md came back identical. HTML-sanitizer OK.`);
}
