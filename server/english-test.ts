// Everything that `wahss`, the server and the MCP server print is in English. This goes
// through every string, template and regex in bin/ and server/ and fails on Swedish.
//
// The Swedish that may stay is old names that are still read. Each exception is in ALLOWED
// with its reason, and one that no longer matches anything fails too, so the list cannot grow
// old.
//
// The words are checked against a list of known words (english-words.txt) and not against one
// of Swedish words, which would never be complete. Not caught: a word that is both Swedish and
// English, words of one letter, and names of fields in log lines. Comments and test files are
// not read.
//
// Plain node, run by `npm run test:fast`.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');

// The words that the strings may contain: English words and the code's own terms. Each was
// added by a person who had read it.
const WORDS_FILE = 'server/english-words.txt';
const KNOWN = new Set(readFileSync(join(ROOT, WORDS_FILE), 'utf8').split('\n').filter(l => l && !l.startsWith('#')).flatMap(l => l.split(' ')));
// `parseError` is two words, and an escape such as a line break in a regex is none.
const wordsOf = (text: string) => (text.replace(/\\[a-zA-Z]/g, ' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').match(/\p{L}{2,}/gu) ?? []).map(w => w.toLowerCase());
const unknown = (text: string) => wordsOf(text).filter(w => !KNOWN.has(w));

// [file, the text, reason]
const ALLOWED: [string, string, string][] = [
  ['server/fields.ts', 'Värde', 'a field name in older plan files'],
  ['server/fields.ts', 'Startad', 'a field name in older plan files'],
  ['server/fields.ts', 'hög', 'a value word in older plan files'],
  ['server/fields.ts', 'låg', 'a value word in older plan files'],
  ['server/fields.ts', 'människa', 'a value word in older plan files'],
  ['server/columns.ts', 'Framtid (väntar på beslut/data)', 'an old column name'],
  ['server/columns.ts', 'Pausat / under utredning', 'an old column name'],
  ['server/columns.ts', 'Pausat', 'an old column name'],
  ['server/columns.ts', 'pausat', 'an old column id'],
  ['server/write-fields.ts', 'med-kort', 'an alias for --with-cards'],
  ['server/archive-file.ts', '/^Arkiv/', 'the heading of an archive in Swedish'],
  ['server/archive-file.ts', '/^#{3,4} .*\\(arkiverat utan åtgärd från .*\\)$/', 'the mark in an archive in Swedish'],
  ['server/columns.ts', 'Framtid', 'an old column name'],
  ['server/columns.ts', 'framtid', 'an old column id'],
  ['server/fields.ts', 'Storlek', 'a field name in older plan files'],
  ['server/fields.ts', 'Typ', 'a field name in older plan files'],
  ['server/fields.ts', 'Tilldelad', 'a field name in older plan files'],
  ['server/fields.ts', 'Klar', 'a field name in older plan files'],
  ['server/fields.ts', 'Prioritet', 'a field name in older plan files'],
  ['server/fields.ts', 'medel', 'a value word in older plan files'],
  ['server/team.ts', 'ingen', 'the filter\'s value for a card without an assignee'],
  ['server/team.ts', 'du', 'a word on the Swedish board, so nobody can have it as a name'],
  ['server/team.ts', 'alla', 'a word on the Swedish board, so nobody can have it as a name'],
  ['server/team.ts', 'ej tilldelad', 'a word on the Swedish board, so nobody can have it as a name'],
  ['server/lock.ts', 'Panel öppen', 'the lock\'s reason from a tab that was opened before the server became English'],
  ['bin/wahss.ts', 'sist', 'an alias for last in --position'],
  ['bin/wahss.ts', 'torr', 'a misspelled --check in Swedish'],
  ['bin/wahss.ts', 'torrkorning', 'a misspelled --check in Swedish'],
  ['bin/wahss.ts', 'kontroll', 'a misspelled --check in Swedish'],
  ['bin/lib/client-rules.ts', 'UND_ERR_CONNECT_TIMEOUT', 'an error code from Node (undici)'],
  ['server/archive-file.ts', '(arkiverat utan åtgärd från ${…})', 'the mark in an archive in Swedish'],
  ['bin/wahss.ts', 'med-kort', 'an alias for --with-cards'],
  ['bin/wahss.ts', 'först', 'an alias for first in --position'],
  ['bin/wahss.ts', 'torrkörning', 'a misspelled --check in Swedish'],
  ['bin/lib/client-rules.ts', '/okänt card-id/', 'an answer from a server that is still running an older version'],
  ['bin/lib/mcp-tools.ts', '/\\s*(?:Send it again|Gör om den)\\.?/gi', 'an answer from a server that is still running an older version'],
];

const files = ['bin', 'bin/lib', 'server'].flatMap(dir => readdirSync(join(ROOT, dir))
  .filter(f => f.endsWith('.ts') && !f.endsWith('-test.ts')).map(f => `${dir}/${f}`))
  // More files, named on the command line.
  .concat(process.argv.slice(2));

const found: string[] = [];
const used = new Set<string>();
let strings = 0;
for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true,
    file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    let text: string | null = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateExpression(node)) text = [node.head.text, ...node.templateSpans.map(s => s.literal.text)].join('${…}');
    else if (ts.isRegularExpressionLiteral(node)) text = node.text;
    if (text !== null) {
      strings++;
      if (unknown(text).length) {
        const allowed = ALLOWED.find(([f, t]) => f === file && t === text);
        if (allowed) used.add(`${file} ${text}`);
        else found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${[...new Set(unknown(text))].join(', ')} – ${JSON.stringify(text).slice(0, 120)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) { passed++; return; }
  failed++;
  console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got, null, 2)}`);
}

eq(found, [], `unknown words. If the word is English or a term in the code, add it to ${WORDS_FILE}`);
eq(ALLOWED.filter(([f, t]) => !used.has(`${f} ${t}`)).map(([f, t]) => `${f} ${t}`), [], 'exceptions that no longer match anything');
// CONTROLS: the search read the files, and it tells the two languages apart.
eq(files.length > 40 && strings > 2000, true, `the files were read (${files.length} files, ${strings} strings)`);
eq(['kortet är låst', 'hanterarfel', 'saknar entries[]'].map(t => unknown(t).length > 0), [true, true, true], 'CONTROL Swedish text is recognised');
eq(['the card is locked', 'Nothing was saved', 'parseError\\n'].map(t => unknown(t).length > 0), [false, false, false], 'CONTROL English text is not');

console.log(`\nenglish-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
