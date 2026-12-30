// The documentation for people, on GitHub and in the npm package (tools/package/public-docs.ts):
//
//   1. every link between the pages leads to a page and a heading that exist, and every file that
//      a command in a code block runs exists
//   2. the pages list the same commands, options, endpoints, request fields, side effects and MCP
//      tools as the code
//   3. no em dash, and no Swedish letters outside the list below
//   4. the list of files in the npm package has every file in server/ and bin/
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WRITE_FIELDS } from './write-fields.ts';
import { APPLY_OP_FIELDS } from './apply.ts';
import { OPS_FOLDER_NAME } from '../bin/lib/client-rules.ts';
import { PUBLIC_DOCS, publicDoc } from '../tools/package/public-docs.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const code = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const doc = (name: string) => readFileSync(publicDoc(name), 'utf8');

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}
const sorted = (list: Iterable<string>) => [...new Set(list)].sort();

// ── 1. Links ────────────────────────────────────────────────────────────────
const withoutCode = (text: string) => text.replace(/^(`{3,})[\s\S]*?^\1$/gm, '');
// GitHub's anchor: lower case, punctuation removed, spaces to hyphens.
const anchors = (name: string) => [...withoutCode(doc(name)).matchAll(/^#+ (.+)$/gm)].map(m => m[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-'));
let links = 0;
for (const name of PUBLIC_DOCS) {
  for (const [, target] of withoutCode(doc(name)).matchAll(/(?:\]\(|<img src=")([^)"\s]+)[)"]/g)) {
    if (/^https?:/.test(target)) continue;
    links++;
    const [path, anchor] = target.split('#');
    const file = path === '' ? name : posix.join(posix.dirname(name), path);
    if (file.endsWith('.png')) { eq(existsSync(publicDoc(file)), true, `${name}: the picture ${target} exists`); continue; }
    eq(PUBLIC_DOCS.includes(file) || file === 'LICENSE', true, `${name}: the link ${target} leads to a page`);
    if (anchor !== undefined && PUBLIC_DOCS.includes(file)) eq(anchors(file).includes(anchor), true, `${name}: the link ${target} leads to a heading`);
  }
}
eq(links > 30, true, 'CONTROL the links are found');

// `node tools/x.ts` and `./verify.sh` in a code block. A path that starts with / or a variable is
// the reader's own.
let commandFiles = 0;
for (const [name, text] of [...PUBLIC_DOCS.map(n => [n, doc(n)]), ...['tools/browser-e2e/README.md', 'tools/mutate/README.md'].map(n => [n, code(n)])]) {
  for (const [block] of text.matchAll(/^ *(`{3,})[\s\S]*?^ *\1$/gm)) {
    for (const [, file] of block.matchAll(/(?:\bnode (?:--\S+ )*|(?<=^|\s)\.\/)([\w.][\w./-]*\.(?:ts|mjs|js|sh))\b/gm)) {
      commandFiles++;
      eq(existsSync(join(ROOT, file)), true, `${name}: the command in a code block runs a file that exists, ${file}`);
    }
  }
}
eq(commandFiles > 5, true, 'CONTROL the files in the code blocks are found');

// The text under one heading, without the code blocks.
const part = (text: string, title: string) => withoutCode(text).split(/^## /m).find(s => s.startsWith(`${title}\n`)) ?? '';

// ── 2. The same names as the code ───────────────────────────────────────────
const main = code('bin/wahss.ts');
const commands = [...main.slice(main.indexOf('switch (cmd)')).matchAll(/^ {4}case '([a-z-]+)':/gm)].map(m => m[1]);
eq(commands.length > 15, true, 'CONTROL the commands are found');
eq(sorted([...doc('docs/cli.md').matchAll(/^(?:PORT=\d+ )?wahss ([a-z][a-z-]*)/gm)].map(m => m[1])), sorted([...commands, 'start']), 'cli.md: an example of every command');
const inReadme = [...doc('README.md').matchAll(/^\| `wahss ([a-z][a-z-]*)/gm)].map(m => m[1]);
eq(sorted(inReadme).filter(c => ![...commands, 'start', 'mcp'].includes(c)), [], 'README: the commands in the table exist');
// Every option in cli.md is one that wahss knows.
const known = new Set([...Object.values(WRITE_FIELDS).flat(), ...[...main.matchAll(/--([a-z][a-z-]+)/g)].map(m => m[1])]);
const KNOWN_ELSEWHERE = ['verbose', 'help', 'edit', 'delete', 'file']; // `--edit`, `--delete` and `--file` come with comments
eq(sorted([...doc('docs/cli.md').matchAll(/(?<![\w"-])--([a-z][a-z-]+)/g)].map(m => m[1])).filter(o => !known.has(o) && !KNOWN_ELSEWHERE.includes(o)), [], 'cli.md: every option exists');

// Every environment variable that the code reads, in cli.md and nowhere missing. Not the ones that
// the system or an agent sets.
const productionCode = ['server', 'bin', '.claude/hooks'].flatMap(d => readdirSync(join(ROOT, d), { recursive: true, encoding: 'utf8' }).map(f => posix.join(d, f)))
  .filter(f => f.endsWith('.ts') && !f.endsWith('-test.ts')).map(f => [f, code(f)]);
const variables = productionCode.flatMap(([, text]) => [...text.matchAll(/\benv(?:\.|\[')([A-Z][A-Z_]+)/g)].map(m => m[1])).filter(v => v !== 'XPC_SERVICE_NAME');
eq(variables.length > 10, true, 'CONTROL the environment variables are found');
eq(sorted([...part(doc('docs/cli.md'), 'Settings').matchAll(/`(PORT|WAHSS_[A-Z_]+)`/g)].map(m => m[1])), sorted(variables), 'cli.md: every environment variable that the code reads, and no other');

const routes = [...code('server/index.ts').matchAll(/^router\.(get|post|put|patch|delete)\('(\/api\/[^']+)'/gm)].map(m => `${m[1].toUpperCase()} ${m[2]}`);
const api = doc('docs/api.md');
const endpointRows = [...api.matchAll(/^\| `([A-Z]+ \/api\/[^`]+)` \| ([^|]*)\|/gm)].map(m => [m[1], m[2]]);
eq(sorted(endpointRows.map(r => r[0])), sorted(routes), 'api.md: every endpoint, and no other');

// The status codes that the server names itself, and 200, which Express sends when nothing else is said.
const statuses = productionCode.filter(([f]) => f.startsWith('server/'))
  .flatMap(([, text]) => [...text.matchAll(/\bstatus(?:\(|: )([^;,)}\n]*)/g)].flatMap(m => m[1].match(/\b[2-5]\d\d\b/g) ?? []));
eq(statuses.length > 30, true, 'CONTROL the status codes are found');
eq(sorted([...part(api, 'Status codes').matchAll(/^\| `(\d{3})` \|/gm)].map(m => m[1])), sorted(['200', ...statuses]), 'api.md: every status code that the server sends, and no other');

const names = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map(m => m[1]);
const BODY_OF: Record<string, string> = {
  'POST /api/projects': 'projects.create', 'PUT /api/board/:project': 'board.put', 'POST /api/plan/:project': 'plan.create',
  'POST /api/cards/:project/:cardId/archive': 'cards.archive', 'POST /api/headers/:project': 'headers.create', 'POST /api/apply/:project': 'apply',
  'POST /api/columns/:project': 'columns.create', 'PATCH /api/columns/:project/:columnId': 'columns.rename', 'POST /api/team': 'team.create', 'PATCH /api/team/:id': 'team.rename', 'DELETE /api/team/:id': 'team.delete', 'POST /api/doc-title/:project': 'doc.title',
  'POST /api/repair/:project': 'repair', 'POST /api/prune/:project': 'prune', 'POST /api/pause/:project': 'pause.create', 'POST /api/lock': 'lock.create',
  'PUT /api/lock/:lockId/refresh': 'lock.refresh', 'PUT /api/ui-state': 'ui-state.put',
};
eq(sorted([...Object.values(BODY_OF), 'cards.create', 'cards.patch']), sorted(Object.keys(WRITE_FIELDS)), 'CONTROL every kind of write is compared');
for (const [endpoint, kind] of Object.entries(BODY_OF)) eq(sorted(names(endpointRows.find(r => r[0] === endpoint)?.[1] ?? '')), sorted(WRITE_FIELDS[kind]), `api.md: the fields of ${endpoint}`);
const firstCells = (text: string) => [...text.matchAll(/^\| ([^|]*`[^|]*) \|/gm)].flatMap(m => names(m[1]));
eq(sorted(firstCells(part(api, 'Create and change cards'))), sorted([...WRITE_FIELDS['cards.create'], ...WRITE_FIELDS['cards.patch']].filter(f => f !== 'priority')), 'api.md: the fields of a card');
const opFields = [...doc('docs/cli.md').matchAll(/^- \*\*Fields\*\* .*$/gm)].flatMap(m => names(m[0]));
eq(sorted([...opFields, 'op', 'id', 'ref', 'position', 'index']), sorted(Object.values(APPLY_OP_FIELDS).flat()), 'cli.md: the fields of an operation');
// A file that is applied twice makes the new cards again, so every command that applies one removes it too.
const applied = [...doc('docs/cloud-sessions.md').matchAll(/wahss apply (?!\S+ --check)(\S+?)(?: && git rm -f (\S+?))?(?=[`\n])/g)].map(m => [m[1], m[2]]);
eq(applied, [[`${OPS_FOLDER_NAME}/fix-export.json`, `${OPS_FOLDER_NAME}/fix-export.json`], ['FILE', 'FILE']], 'cloud-sessions.md: a file is applied and removed in one step');

// server/e2e-write-test.ts compares the table with real answers from the server.
const sideEffects = firstCells(part(api, 'What else a write can do'));
eq(sideEffects.length > 4, true, 'CONTROL the side effects are found');

const tools = [...code('bin/lib/mcp-tools.ts').matchAll(/registerTool\('(\w+)'/g)].map(m => m[1]);
const mcp = doc('docs/mcp.md');
eq(sorted(firstCells(part(mcp, 'Tools'))), sorted(tools), 'mcp.md: every tool, and no other');
const reasons = [...code('bin/lib/mcp-tools.ts').matchAll(/^ {4}case '([a-z-]+)':$/gm)].map(m => m[1]);
eq(sorted(firstCells(part(mcp, 'Answers'))), sorted([...reasons, 'written', 'queued', 'unknown', 'not-written', 'outcome', 'reason']), 'mcp.md: every outcome and reason');

// ── 3. The text ─────────────────────────────────────────────────────────────
// The Swedish names the format still reads, and one column name as an example.
const SWEDISH = /Värde|Tilldelad|hög|låg|människa|väntar på|[Kk]lar(?: |-)för(?: |-)test/g;
for (const name of PUBLIC_DOCS) {
  const text = doc(name);
  eq(text.match(/—/g), null, `${name}: no em dash`);
  eq(sorted(text.replace(SWEDISH, '').match(/\S*[åäö]\S*/gi) ?? []), [], `${name}: no Swedish`);
}

// ── 4. The files of the npm package ─────────────────────────────────────────
// The build of the package compares the whole list, but only `./verify.sh --all` runs it. A new
// file in server/ or bin/ is the usual reason that it stops, and it is found here.
const list = code('tools/package/files.txt').split('\n').filter(f => /^(server|bin)\//.test(f));
const sources = ['server', 'bin'].flatMap(d => readdirSync(join(ROOT, d), { recursive: true, encoding: 'utf8' }).map(f => posix.join(d, f)))
  .filter(f => f.endsWith('.ts') && !f.endsWith('-test.ts')).map(f => f.replace(/\.ts$/, '.js'));
eq(list.sort(), sources.sort(), 'tools/package/files.txt: every file in server/ and bin/, and no other');

console.log(`\ndocs-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
