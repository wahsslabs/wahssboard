// Search (bin/lib/search.ts), shared by `wahss search` and the MCP server's
// `wahssboard_search_cards`: the matching (short words, numbers, accents, several words, parts
// of words), the body, the ranking, the limit, how the archive is divided, compared with
// parseArchiveHeadings on real archives, and the size of the MCP response at the limit. Plain
// node: `node server/search-test.ts` (part of `npm run test:fast`).

import { readFileSync, existsSync } from 'node:fs';
import { archivePath } from './archive-file.ts';
import { searchCards, archiveCards, queryWords, SEARCH_MAX_HITS, ARCHIVE_COLUMN } from '../bin/lib/search.ts';
import { searchResult, LIST_CARDS_MAX_BYTES } from '../bin/lib/mcp-tools.ts';
import { parseArchiveHeadings } from './board-rules.ts';
import { REGISTRY_PATH } from './paths.ts';
import { loadConfig, expandPath } from './project-registry.ts';
import { emptyRegistryError, samplePlans } from '../tools/registry-check.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  if (ok) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}
function truthy(v: unknown, label: string) {
  if (v) passed++;
  else { failed++; console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`); }
}
function throws(fn: () => unknown, re: RegExp, label: string) {
  try { fn(); failed++; console.log(`FAIL  ${label}  (did not throw)`); }
  catch (e) { if (re.test(String(e.message))) passed++; else { failed++; console.log(`FAIL  ${label}  (error: ${e.message})`); } }
}

const card = (id: string, title: string, description = '', extra: Record<string, unknown> = {}) => ({ id, title, description, ...extra });
const sources = [
  {
    project: 'Alfa',
    columns: [
      { id: 'backlog', cards: [
        card('a1', 'MCP and chat about coffee', 'Bring a clean mug'),
        card('a2', 'Heading', '', { isHeader: true }),
        card('a3', 'Other card', 'See \u00a712 in the lease and <code>wahss apply</code> &amp; more'),
        card('a4', 'Picnic', 'Pack the basket<br>- Lemonade for the zebra'),
        card('a6', 'Links: `<a href>` in the title about R&amp;D', 'No text about the matter'),
      ] },
      { id: 'done', cards: [card('a5', 'Finished', 'A card about mcp-the server')] },
    ],
  },
  {
    project: 'Beta',
    columns: [{ id: 'doing', cards: [card('b1', 'Blåbärssoppa', 'Värm soppan när gästerna kommer')] }],
    archiveMd: '# Archive\n\nIntroduction with zebra – no card.\n\n## 2026-11\n\n#### Archived MCP card\nThe body mentions zebra.\n- **Id:** archive-1\n\n### Without id\nText\n',
  },
];
const ids = (r: { hits: { id?: string; }[]; }) => r.hits.map(h => h.id ?? '-');

// ── Matching ──
eq(ids(searchCards(sources, 'MCP')), ['a1', 'archive-1', 'a5'], 'a short word (3 characters) is found; hits in the title before hits in the body');
eq(ids(searchCards(sources, 'mcp chat')), ['a1'], 'every word must be there');
eq(ids(searchCards(sources, '12')), ['a3'], 'numbers and § are found');
eq(ids(searchCards(sources, 'blabarssoppa')), ['b1'], 'a query without accents finds å/ä/ö');
eq(ids(searchCards(sources, 'VÄRM')), ['b1'], 'case does not matter');
eq(ids(searchCards(sources, 'apply & more')), ['a3'], 'entities are decoded, tags do not match');
eq(ids(searchCards(sources, 'code')), [], 'names of tags in the body are not text');
eq(searchCards(sources, '<a href>').hits.map(h => [h.id, h.in]), [['a6', 'title']], 'a tag mentioned in the title is text and can be searched for');
eq(ids(searchCards(sources, 'r&d')), ['a6'], 'entities in the title are decoded (r&d finds R&amp;D)');
{
  // The archive is searched as raw text, where the server has written the body's first
  // character as an entity.
  const archive = [{ project: 'P', columns: [], archiveMd: '# Archive\n\n## 2026-12\n\n#### One\n&#35;# Background\n- **Id:** s-1\n\n#### Two\n&#45;-- divided\n- **Id:** s-2\n' }];
  eq([ids(searchCards(archive, '## background')), ids(searchCards(archive, '---'))], [['s-1'], ['s-2']], 'the archive\'s structure entities are decoded (## and ---)');
}
eq(ids(searchCards(sources, 'zeb')), ['a4', 'archive-1'], 'part of a word; the bullets in the body are included; the archive\'s introduction is no card');
eq(searchCards(sources, 'heading').hits.map(h => h.isHeader), [true], 'a heading is marked');
throws(() => searchCards(sources, '   '), /search/, 'an empty query is rejected');
eq(queryWords('  Två   Ord '), ['tva', 'ord'], 'the query is split on spaces and normalised');

// ── The excerpt and the archive ──
const b1 = searchCards(sources, 'gästerna').hits[0];
eq([b1.in, b1.snippet], ['body', 'Värm soppan när gästerna kommer'], 'the excerpt is the original text, not the normalised one');
// A ligature becomes two characters when it is normalised (ﬁ → fi), so an index in the
// normalised text is not an index in the original. The excerpt must be right anyway.
const ligatures = [{ project: 'L', columns: [{ id: 'backlog', cards: [card('l1', 'Ligatures', `${'ﬁ'.repeat(60)} targetword end`)] }] }];
truthy(/targetword end$/.test(searchCards(ligatures, 'targetword').hits[0]?.snippet ?? ''), 'the excerpt is right when normalising changes the length');
const archiveHit = searchCards(sources, 'the body mentions').hits[0];
eq([archiveHit.project, archiveHit.column, archiveHit.section, archiveHit.id], ['Beta', ARCHIVE_COLUMN, '2026-11', 'archive-1'], 'hit in the archive: column, section, and the id from the Id line');
eq(searchCards(sources, 'archive-1').total, 0, 'the Id line is not searchable text');
eq(archiveCards(sources[1].archiveMd).map(c => [c.title, c.id ?? null]), [['Archived MCP card', 'archive-1'], ['Without id', null]], 'the archive is divided into cards');

// In an archive with CRLF the heading line carries a `\r`, and the cards must still be found.
{
  const crlf = '# A\r\n\r\n## 2026-01\r\n\r\n### Title\r\nA zebra\r\n- **Id:** crlf-1\r\n';
  eq(archiveCards(crlf), [{ title: 'Title', section: '2026-01', body: 'A zebra\n', id: 'crlf-1' }], 'archive with CRLF: the card is read');
  eq(searchCards([{ project: 'P', archiveMd: crlf }], 'zebra').hits.map(h => h.id), ['crlf-1'], 'archive with CRLF: the search finds it');
  eq(parseArchiveHeadings(crlf), [{ type: 'section', text: '2026-01' }, { type: 'card', text: 'Title' }], 'archive with CRLF: the headings are read (wahss list --archive)');
}
// The grammar must not drift from parseArchiveHeadings: the same titles, in the same order, in
// every real archive on the computer.
const registered = loadConfig().projects;
let archivesRead = 0;
for (const p of registered) {
  let path: string;
  try { path = archivePath(expandPath(p.path)); } catch { continue; } // two archives, or one that cannot be read
  if (!existsSync(path)) continue;
  const md = readFileSync(path, 'utf8');
  archivesRead++;
  eq(archiveCards(md).map(c => c.title), parseArchiveHeadings(md).filter(h => h.type === 'card').map(h => h.text), `archive titles = parseArchiveHeadings (${p.name})`);
}
// The made-up archives (server/test-plans/) are read in every run, and counted apart.
const samples = samplePlans();
eq(samples.error, null, 'the made-up plans are all there');
for (const p of samples.plans) {
  const archive = archivePath(p.path);
  if (!existsSync(archive)) continue;
  const md = readFileSync(archive, 'utf8');
  const titles = parseArchiveHeadings(md).filter(h => h.type === 'card').map(h => h.text);
  truthy(titles.length > 0, `made-up archive has entries (${p.name})`);
  eq(archiveCards(md).map(c => c.title), titles, `archive titles = parseArchiveHeadings (${p.name})`);
}
const emptyError = registered.length === 0 ? emptyRegistryError(REGISTRY_PATH) : null;
if (emptyError) {
  failed++;
  console.log(`FAIL  ${emptyError}`);
} else if (registered.length === 0) {
  console.log(`WARNING  the registry ${REGISTRY_PATH} is empty or missing, so no real archive was tested.`);
} else {
  truthy(archivesRead > 0, 'at least one real archive tested');
}

// ── The limit and the size of the response ──
const long = 'x'.repeat(200);
const many = [{ project: 'Gamma', columns: [{ id: 'backlog', cards: Array.from({ length: 120 }, (_, i) => card(`g${i}`, `${long} ${i}`, `${long} hit ${long}`)) }] }];
const limit = searchCards(many, 'hit');
eq([limit.hits.length, limit.total, limit.truncated], [SEARCH_MAX_HITS, 120, true], 'the limit: 50 hits, the total, and cut');
eq(searchCards(many, 'hit', { max: 200 }).truncated, false, 'below the limit the response is not cut');
const answer = searchResult('hit', limit, { projects: 1, skipped: [{ project: 'Delta', reason: '404' }], archive: false });
const text = answer.content[0].type === 'text' ? answer.content[0].text : '';
truthy(Buffer.byteLength(text) < LIST_CARDS_MAX_BYTES, `the text of the MCP response at the limit below ${LIST_CARDS_MAX_BYTES} bytes (${Buffer.byteLength(text)})`);
truthy(Buffer.byteLength(JSON.stringify(answer.structuredContent)) < LIST_CARDS_MAX_BYTES, 'structuredContent at the limit is below the maximum');
truthy(/\b50\b/.test(text) && /Delta \(404\)/.test(text), 'the response says that it was cut and which project was not searched');

console.log(`\nsearch-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
