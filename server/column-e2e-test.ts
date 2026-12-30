// Columns of one's own, end to end: a real server, the real `bin/wahss` and a real PLAN.md on
// disk. Every way of writing to and from such a column.
//
// - A card ends up in the column that the caller asked for and nowhere else: the state is read
// with the parser, and every card must be in the file exactly once after every write.
// - An own column is neutral: a move there adds no date, a move from Done removes Completed,
// which is Done's rule, and nothing is archived from it.
// - No other line changes: the file's lines that are not blank, except the dates, are the same
// before and after a move.
//
// A file of its own and not a part of `e2e-write-test.ts`, so that the tests share no state
// and can be run alone. The setup is the same as there: a port from the system, registry and
// state in a temporary folder, a lock file of its own for the CLI, and `finally` kills the
// server.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localDateString } from './board-rules.ts';
import { parsePlan } from './parser.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const SERVER = resolve(REPO_ROOT, 'server/index.ts');
const WAHSS_BIN = resolve(REPO_ROOT, 'bin/wahss');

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

const WAIT_LIMIT_MS = 120_000;
async function waitFor(condition, limitMs = WAIT_LIMIT_MS) {
  const end = Date.now() + limitMs;
  for (;;) {
    let value = null;
    try { value = await condition(); } catch { /* not up yet */ }
    if (value || Date.now() >= end) return value;
    await new Promise<void>(r => setTimeout(r, 100));
  }
}
function freePort() {
  return new Promise<number>(r => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = (probe.address() as AddressInfo);
      probe.close(() => r(port));
    });
  });
}

const dir = mkdtempSync(resolve(tmpdir(), 'wahss-column-e2e-'));
const today = localDateString();
let server = null;
let url = '';

// ── The projects ──
// One per test, so that none counts on what another left.
const project: { name: string; path: string; }[] = [];
function newProject(name: string, lines: string[], { lineBreak = true } = {}) {
  const path = resolve(dir, name, 'PLAN.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join('\n') + (lineBreak ? '\n' : ''), 'utf8');
  project.push({ name: name, path });
  return path;
}

// Built-in and own columns mixed, with a heading, a comment below an own heading, and Swedish
// letters and an emoji in a column's name.
const OWN = [
  '# OWN – Plan', '', 'Intro that must stay.', '',
  '## Backlog', '',
  '### Section A', '- **Id:** h:section-a', '',
  '### Card B1', 'text b1', '- **Added:** 2026-08-01', '- **Planned:** 2020-01-01', '- **Id:** b:1', '',
  '### Card B2', 'text b2', '- **Added:** 2026-08-01', '- **Id:** b:2', '',
  '## Doing', '',
  '### Card D1', 'text d1', '- **Added:** 2026-08-01', '- **Started:** 2026-01-02', '- **Id:** d:1', '',
  '## Ready for deploy', '',
  '<!-- waiting for the printer -->', '',
  '### Card R1', 'text r1', '- **Added:** 2026-08-01', '- **Planned:** 2020-01-01', '- **Id:** r:1', '',
  '### Heading R', '- **Id:** h:heading-r', '',
  '### Card R2', 'text r2', '- **Added:** 2026-08-01', '- **Id:** r:2', '',
  '## Klar för test 🧪', '',
  '## Done', '',
  '### Card K1', 'text k1', '- **Added:** 2026-08-01', '- **Completed:** 2026-01-03', '- **Id:** k:1', '',
];
const planOwn = newProject('OWN', OWN);
// The same file once more, for the tests that must not inherit the state of OWN.
const planPut = newProject('PUT', OWN);
const planBatch = newProject('BATCH', OWN);
const planArchive = newProject('ARCHIVE', OWN);
// Only own columns, no Backlog, and the file starts with a column heading.
const planOnly = newProject('ONLY', ['## To do', '', '### Section', '- **Id:** h:section', '', '## Ongoing', '', '## Finished ✔', '']);
// An own column first, then Backlog: Backlog must still be the default.
const planWithBacklog = newProject('WITHBACKLOG', ['# P', '', '## Inbox', '', '## Backlog', '', '## Done', '']);
// Taken ids: `## Done.` and `## Archive` are own columns with a suffix. The file has a real
// Done too, and the test writes an PLAN-ARCHIVE.md.
const planSuffix = newProject('SUFFIX', ['# P', '', '## Backlog', '', '### Archive-needle A', 'text', '- **Added:** 2026-08-01', '- **Id:** s:a', '', '## Done.', '', '### Card', 'text', '- **Added:** 2026-08-01', '- **Id:** t:1', '', '## Archive', '', '### Archive-needle B', 'text', '- **Added:** 2026-08-01', '- **Id:** s:b', '', '## Done', '']);
// Two headings with the same id: the file cannot be read, and the error must reach the user.
const planBroken = newProject('BROKEN', ['# P', '', '## Archive', '', '## Archive column', '', '### Card', 'text', '- **Id:** t:1', '']);
newProject('DOUBLE', ['# P', '', '## Ready', '', '## 🎯 Ready', '']);

// For adding, renaming and deleting: no Doing, an own column with cards, an empty one, one
// with prose, and one with only a comment below the heading.
const K2 = [
  '# K2 – Plan', '',
  '## Backlog', '',
  '### Card A', 'text a', '- **Added:** 2026-08-01', '- **Id:** a:1', '',
  '## Ready for deploy', '',
  '### Card R', 'text r', '- **Added:** 2026-08-01', '- **Id:** r:1', '',
  '## Empty own', '',
  '## Notes', '', 'Free prose that looks empty on the board.', '',
  '## Only comment', '', '<!-- nothing here -->', '',
  '## Done', '',
];
const planK2 = newProject('K2', K2);
const planPause = newProject('PAUSE', K2);
newProject('OTHER', K2);
// Handwritten cards without Added and Id: their id is made from the column's.
const planHand = newProject('HAND', ['# HAND', '', '## Backlog', '', '### Sketch', 'in backlog', '', '## Ready', '', '### Sketch', 'text one', '', '### Build', 'text two', '', '## Done', '']);

type CliResult = { code: number | null; out: string; err: string; };
function cli(projectNames: string, args: string[], stdin?: string) {
  return new Promise<CliResult>(r => {
    const child = spawn('node', [WAHSS_BIN, ...args, '--project', projectNames], {
      env: { ...process.env, WAHSS_URL: url, WAHSS_LOCK_FILE: resolve(dir, `lock-${process.pid}.json`) },
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => r({ code, out, err }));
  });
}
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* no JSON response */ }
  return { status: res.status, data };
}

// The state of a file, read with the parser: column id → card titles in order.
const state = (path: string) => Object.fromEntries(parsePlan(readFileSync(path, 'utf8')).columns.map(c => [c.id, c.cards.map(k => k.title)]));
const card = (path: string, id: string) => {
  for (const c of parsePlan(readFileSync(path, 'utf8')).columns) {
    for (const k of c.cards) if (k.id === id) return { col: c.id, started: k.started, done: k.done, isHeader: k.isHeader };
  }
  return null;
};
// The file's lines that are not blank, without dates, sorted: what a move must not touch.
const STAMP_RE = /^- \*\*(Started|Completed):\*\* /;
const lines = (text: string) => text.split('\n').filter(l => l !== '' && !STAMP_RE.test(l)).sort();
const read = (path: string) => readFileSync(path, 'utf8');
// Every card id is in the file exactly once.
const allIds = (path: string) => parsePlan(read(path)).columns.flatMap(c => c.cards.map(k => k.id)).sort();

try {
  const configPath = resolve(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ projects: project }), 'utf8');
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  server = spawn('node', [SERVER], {
    env: { ...process.env, PORT: String(port), WAHSS_CONFIG: configPath, WAHSS_STATE_DIR: resolve(dir, 'logs'), XPC_SERVICE_NAME: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  server.stdout.on('data', d => { bootLog += d; });
  server.stderr.on('data', d => { bootLog += d; });
  const up = await waitFor(async () => (await fetch(`${url}/api/projects`)).ok);
  truthy(up, 'column-e2e: the server started on the temporary config');
  if (!up) { console.log(bootLog); throw new Error('the server did not start'); }

  // ── 1. Reading: the board shows the file's columns ──
  {
    const b = await api('GET', '/api/board/OWN');
    eq(b.data.columns.map(c => [c.id, c.name, c.custom, c.emoji]), [
      ['backlog', 'Backlog', false, '📋'], ['doing', 'Doing', false, '🚀'],
      ['ready-for-deploy', 'Ready for deploy', true, ''], ['klar-för-test', 'Klar för test 🧪', true, ''],
      ['done', 'Done', false, '✅'],
    ], 'read: the board gives the file\'s columns in order, own ones marked custom with the heading\'s text as their name');
    eq(b.data.columns.find(c => c.id === 'ready-for-deploy').cards.map(k => k.title), ['Card R1', 'Heading R', 'Card R2'], 'read: the cards below the own heading are in the own column');
    // --due: the card that is due in the own column is included.
    eq(b.data.due.map(d => [d.id, d.column]), [['b:1', 'backlog'], ['r:1', 'ready-for-deploy']], 'read: due includes the card in the own column');
    eq(b.data.togglableColumns.map(c => c.id), ['discovery', 'waiting', 'later'], 'read: the optional ones are the three built-in, no own ones');

    const due = await cli('OWN', ['list', '--due']);
    truthy(due.code === 0 && /r:1\tready-for-deploy\t2020-01-01\tCard R1/.test(due.out), `read: wahss list --due shows the card in the own column (${due.out}${due.err})`);
    // The column by name, by id and in capitals.
    for (const form of ['Ready for deploy', 'ready-for-deploy', 'READY FOR DEPLOY']) {
      const l = await cli('OWN', ['list', '--column', form]);
      truthy(l.code === 0 && l.out.includes('[ready-for-deploy] Ready for deploy (2)') && l.out.includes('Card R1') && !l.out.includes('Card B1'),
        `read: wahss list --column ${JSON.stringify(form)} shows the own column (${l.out}${l.err})`);
    }
    // An unknown column is an error; with --due a message on stderr and exit 0. A built-in one
    // that the file lacks is empty, since a script may read doing and review in every project.
    for (const [extra, code] of [[[], 1], [['--json'], 1], [['--due'], 0]] as [string[], number][]) {
      const unknown = await cli('OWN', ['list', '--column', 'No such', ...extra]);
      eq([unknown.code, unknown.out, unknown.err], [code, '', "wahss: the column 'no-such' does not exist. Columns in the file: backlog, doing, ready-for-deploy, klar-för-test, done\n"],
        `read: wahss list --column with an unknown column ${extra}: exit ${code} and the message`);
    }
    const empty = await cli('OWN', ['list', '--column', 'review']);
    eq([empty.code, empty.out, empty.err], [0, '', ''], 'read: a built-in column that is missing in the file is empty, exit 0');
    const emptyJson = await cli('OWN', ['list', '--column', 'pausat', '--json']);
    eq([emptyJson.code, emptyJson.out, emptyJson.err], [0, '[]\n', ''], 'read: with the old name and --json too');
    const s = await cli('OWN', ['show', 'r:1']);
    truthy(s.code === 0 && /Column:\s+ready-for-deploy/.test(s.out), `read: wahss show says which own column the card is in (${s.out}${s.err})`);
  }

  // ── 2. wahss move to and from an own column ──
  {
    const before = read(planOwn);
    const ids = allIds(planOwn);
    // By name. The card goes before the first heading, as in Backlog, not on top as in Doing.
    const m1 = await cli('OWN', ['move', 'b:1', 'Ready for deploy']);
    eq([m1.code, state(planOwn)['ready-for-deploy'], state(planOwn).backlog], [0, ['Card R1', 'Card B1', 'Heading R', 'Card R2'], ['Section A', 'Card B2']],
      `move: by name the card ends up in the own column, before the first heading (${m1.err})`);
    eq(card(planOwn, 'b:1'), { col: 'ready-for-deploy', started: null, done: null, isHeader: false }, 'move: a move to an own column adds no date');
    eq(lines(read(planOwn)), lines(before), 'move: no other line changed');
    eq(allIds(planOwn), ids, 'move: every card is still there exactly once');

    // Back, and then by id and in capitals.
    eq((await cli('OWN', ['move', 'b:1', 'backlog'])).code, 0, 'move: back to Backlog');
    eq(card(planOwn, 'b:1')?.col, 'backlog', 'move: the card is in Backlog again');
    eq((await cli('OWN', ['move', 'b:1', 'ready-for-deploy'])).code, 0, 'move: by id');
    eq(card(planOwn, 'b:1')?.col, 'ready-for-deploy', 'move: by id the card ends up in the own column');
    eq((await cli('OWN', ['move', 'b:1', 'backlog'])).code, 0, 'move: back again');
    eq((await cli('OWN', ['move', 'b:1', '--column', 'READY-FOR-DEPLOY'])).code, 0, 'move: in capitals and with --column');
    eq(card(planOwn, 'b:1')?.col, 'ready-for-deploy', 'move: in capitals the card ends up in the own column');
    // Swedish letters and an emoji in the name.
    eq((await cli('OWN', ['move', 'b:1', 'Klar för test 🧪'])).code, 0, 'move: a name with Swedish letters and an emoji');
    eq([card(planOwn, 'b:1')?.col, state(planOwn)['klar-för-test']], ['klar-för-test', ['Card B1']], 'move: the card is in the column with Swedish letters');
    eq(lines(read(planOwn)), lines(before), 'move: after five moves every other line is unchanged');

    // From Doing: Started stays. From Done: Completed is removed.
    eq((await cli('OWN', ['move', 'd:1', 'ready-for-deploy'])).code, 0, 'move: from Doing to an own column');
    eq(card(planOwn, 'd:1'), { col: 'ready-for-deploy', started: '2026-01-02', done: null, isHeader: false }, 'move: Started stays when the card leaves Doing for an own column');
    eq((await cli('OWN', ['move', 'k:1', 'klar-för-test'])).code, 0, 'move: from Done to an own column');
    eq(card(planOwn, 'k:1'), { col: 'klar-för-test', started: null, done: null, isHeader: false }, 'move: Completed is removed when the card leaves Done for an own column');
    // From an own column to Doing and Done: the dates are added as usual.
    eq((await cli('OWN', ['move', 'r:2', 'done'])).code, 0, 'move: from an own column to Done');
    eq(card(planOwn, 'r:2'), { col: 'done', started: null, done: today, isHeader: false }, 'move: CONTROL a move from an own column to Done adds Completed');
    eq((await cli('OWN', ['edit', 'r:2', '--column', 'Ready for deploy'])).code, 0, 'move: edit --column by name');
    eq(card(planOwn, 'r:2'), { col: 'ready-for-deploy', started: null, done: null, isHeader: false }, 'move: edit --column to an own column removes Completed');
    eq((await cli('OWN', ['move', 'r:1', 'doing'])).code, 0, 'move: from an own column to Doing');
    eq(card(planOwn, 'r:1'), { col: 'doing', started: today, done: null, isHeader: false }, 'move: CONTROL a move from an own column to Doing adds Started');
    eq(allIds(planOwn), ids, 'move: after all the moves every card is still there exactly once');

    // A column that does not exist: the error lists the file's columns, the own ones too.
    const error = await cli('OWN', ['move', 'b:2', 'No such']);
    truthy(error.code !== 0 && error.err.includes('no-such') && error.err.includes('ready-for-deploy') && error.err.includes('klar-för-test'),
      `move: an unknown column gives an error that lists the own columns (${error.err})`);
    eq(card(planOwn, 'b:2')?.col, 'backlog', 'move: and the card stays');
  }

  // ── 3. A new card, a new heading and a move of a section in an own column ──
  {
    const ids = allIds(planOwn);
    const a = await cli('OWN', ['add', 'New in own', '--column', 'Ready for deploy', '--type', 'bug']);
    eq(a.code, 0, `add: a new card in an own column (${a.err})`);
    const newId = parsePlan(read(planOwn)).columns.flatMap(c => c.cards).find(k => k.title === 'New in own')?.id;
    eq(card(planOwn, newId), { col: 'ready-for-deploy', started: null, done: null, isHeader: false }, 'add: the card is in the own column, without dates');
    const iCol = state(planOwn)['ready-for-deploy'];
    truthy(iCol.indexOf('New in own') < iCol.indexOf('Heading R'), `add: the card is before the first heading (${JSON.stringify(iCol)})`);
    eq(allIds(planOwn), [...ids, newId].sort(), 'add: no other card came or went');

    const h = await cli('OWN', ['header', 'add', 'New heading', '--column', 'klar-för-test']);
    eq([h.code, state(planOwn)['klar-för-test'].includes('New heading')], [0, true], `header: a new heading in an own column (${h.err})`);

    // A card below the heading, with --section in the own column.
    const u = await cli('OWN', ['add', 'Under R', '--column', 'ready-for-deploy', '--section', 'Heading R']);
    eq(u.code, 0, `add: --section in an own column (${u.err})`);
    // Moving a section: the heading and the cards below it, to an own column.
    const beforeSection = state(planOwn);
    const iSection = beforeSection['ready-for-deploy'].slice(beforeSection['ready-for-deploy'].indexOf('Heading R'));
    truthy(iSection.length >= 2, `section: CONTROL the heading has cards below it (${JSON.stringify(iSection)})`);
    const s = await cli('OWN', ['move', 'h:heading-r', 'Klar för test 🧪', '--with-cards']);
    eq(s.code, 0, `section: moving a whole section to an own column (${s.err})`);
    const after = state(planOwn);
    eq(iSection.filter(t => !after['klar-för-test'].includes(t)), [], 'section: the heading and every card below it are in the own column');
    eq(after['ready-for-deploy'].filter(t => iSection.includes(t)), [], 'section: none of them is left behind');
    eq(card(planOwn, 'h:heading-r'), { col: 'klar-för-test', started: null, done: null, isHeader: true }, 'section: the heading is still a heading, with the same id');
    // And to a built-in one: the heading gets no date, the cards do.
    const s2 = await cli('OWN', ['move', 'h:heading-r', 'doing', '--with-cards']);
    eq([s2.code, card(planOwn, 'h:heading-r')], [0, { col: 'doing', started: null, done: null, isHeader: true }], `section: from an own column to Doing, the heading without a date (${s2.err})`);
  }

  // ── 4. PUT /api/board: dragging cards to and from an own column ──
  {
    const before = read(planPut);
    const ids = allIds(planPut);
    const b = await api('GET', '/api/board/PUT');
    const layout = b.data.columns.map(c => ({ id: c.id, cards: c.cards.map(k => ({ id: k.id })) }));
    const take = (id: string) => { for (const c of layout) c.cards = c.cards.filter(k => k.id !== id); };
    const putIn = (col: string, id: string) => layout.find(c => c.id === col).cards.push({ id });
    // b:1 Backlog → own, r:1 own → Backlog, k:1 Done → own, r:2 own → Done.
    take('b:1'); putIn('ready-for-deploy', 'b:1');
    take('r:1'); putIn('backlog', 'r:1');
    take('k:1'); putIn('klar-för-test', 'k:1');
    take('r:2'); putIn('done', 'r:2');
    const put = await api('PUT', '/api/board/PUT', { columns: layout, mtime: b.data.mtime });
    eq(put.status, 200, `put: the layout with own columns is written (${JSON.stringify(put.data?.error)})`);
    eq(state(planPut), {
      backlog: ['Section A', 'Card B2', 'Card R1'], doing: ['Card D1'],
      'ready-for-deploy': ['Heading R', 'Card B1'], 'klar-för-test': ['Card K1'], done: ['Card R2'],
    }, 'put: every card is where the layout says');
    eq([card(planPut, 'b:1'), card(planPut, 'k:1'), card(planPut, 'r:2')], [
      { col: 'ready-for-deploy', started: null, done: null, isHeader: false },
      { col: 'klar-för-test', started: null, done: null, isHeader: false },
      { col: 'done', started: null, done: today, isHeader: false },
    ], 'put: an own column adds no date, Done\'s rule holds both ways');
    eq(lines(read(planPut)), lines(before), 'put: no other line changed');
    eq(allIds(planPut), ids, 'put: every card is still there exactly once');
    eq(put.data.columns.filter(c => c.custom).map(c => c.id), ['ready-for-deploy', 'klar-för-test'], 'put: the response marks the own columns');

    // A layout with a column id that is not in the file is rejected, and the file is
    // untouched.
    const b2 = await api('GET', '/api/board/PUT');
    const error = b2.data.columns.map(c => ({ id: c.id === 'ready-for-deploy' ? 'ready' : c.id, cards: c.cards.map(k => ({ id: k.id })) }));
    const afterPut = read(planPut);
    const put2 = await api('PUT', '/api/board/PUT', { columns: error, mtime: b2.data.mtime });
    eq([put2.status, /"ready"/.test(put2.data?.error || ''), read(planPut) === afterPut], [400, true, true], 'put: a column id that is not in the file gives 400 and the file is untouched');
  }

  // ── 5. The batch: add, move and header in an own column ──
  {
    const ids = allIds(planBatch);
    const ops = [
      { op: 'add', title: 'Batch card', column: 'Ready for deploy', ref: 'new' },
      { op: 'move', id: 'b:1', column: 'klar-för-test' },
      { op: 'move', id: 'k:1', column: 'READY-FOR-DEPLOY' },
      { op: 'header', title: 'Batch heading', column: 'klar-för-test' },
    ];
    const dry = await cli('BATCH', ['apply', '-', '--check'], JSON.stringify(ops));
    eq([dry.code, allIds(planBatch)], [0, ids], `batch: the dry run goes through and writes nothing (${dry.err})`);
    const real = await cli('BATCH', ['apply', '-'], JSON.stringify(ops));
    eq(real.code, 0, `batch: a real run (${real.err})`);
    const l = state(planBatch);
    truthy(l['ready-for-deploy'].includes('Batch card') && l['ready-for-deploy'].includes('Card K1'), `batch: add and move landed in the own column (${JSON.stringify(l)})`);
    eq(l['klar-för-test'], ['Card B1', 'Batch heading'], 'batch: move and header landed in the column with Swedish letters');
    eq([card(planBatch, 'b:1'), card(planBatch, 'k:1')], [
      { col: 'klar-för-test', started: null, done: null, isHeader: false },
      { col: 'ready-for-deploy', started: null, done: null, isHeader: false },
    ], 'batch: no dates in own columns, Completed gone after Done');
    eq(allIds(planBatch).filter(id => ids.includes(id)), ids, 'batch: every earlier card is still there');
  }

  // ── 6. Archiving and deleting from an own column; nothing is archived BY it ──
  {
    const archive = resolve(dirname(planArchive), 'PLAN-ARCHIVE.md');
    const a = await cli('ARCHIVE', ['archive', 'r:1']);
    eq(a.code, 0, `archive: the card in an own column is archived on request (${a.err})`);
    eq(card(planArchive, 'r:1'), null, 'archive: the card is gone from PLAN.md');
    const archiveText = existsSync(archive) ? read(archive) : '';
    truthy(archiveText.includes('### Card R1 (archived from Ready for deploy, not done)') && archiveText.includes('- **Id:** r:1'),
      `archive: the card is in PLAN-ARCHIVE.md, marked with the own column's name (${archiveText})`);
    const d = await cli('ARCHIVE', ['delete', 'r:2', '--yes']);
    eq([d.code, card(planArchive, 'r:2')], [0, null], `archive: deleting from an own column (${d.err})`);

    // More cards in an own column than Done keeps: nothing is archived.
    const limit = (await api('GET', '/api/ui-state')).data.doneKeep ?? 10;
    const many = Array.from({ length: limit + 3 }, (_, i) => ({ op: 'add', title: `Many ${i + 1}`, column: 'klar-för-test' }));
    const archiveBefore = read(archive);
    const m = await cli('ARCHIVE', ['apply', '-'], JSON.stringify(many));
    eq([m.code, state(planArchive)['klar-för-test'].length, read(archive) === archiveBefore], [0, limit + 3, true], `archive: an own column with more cards than Done keeps archives nothing (${m.err})`);
    // CONTROL: the same number in Done archives the surplus.
    const iDone = Array.from({ length: limit + 3 }, (_, i) => ({ op: 'add', title: `Finished ${i + 1}`, column: 'done' }));
    const m2 = await cli('ARCHIVE', ['apply', '-'], JSON.stringify(iDone));
    // A batch does not archive the cards it has just added; the next write archives the
    // surplus.
    const m3 = await cli('ARCHIVE', ['move', 'b:2', 'doing']);
    truthy(m2.code === 0 && m3.code === 0 && read(archive) !== archiveBefore && state(planArchive).done.length === limit,
      `archive: CONTROL the same number in Done is archived down to the limit (${m2.err}${m3.err}, ${state(planArchive).done.length})`);
    eq(state(planArchive)['klar-för-test'].length, limit + 3, 'archive: and the own column\'s cards are still there afterwards');
  }

  // ── 7. Without a Backlog: wahss add without a column uses the file's first column ──
  {
    const before = read(planOnly);
    truthy(before.startsWith('## To do\n'), 'no backlog: CONTROL the file starts with a column heading');
    const a = await cli('ONLY', ['add', 'First card']);
    eq(a.code, 0, `no backlog: wahss add without a column goes through (${a.err})`);
    eq(state(planOnly), { 'to-do': ['First card', 'Section'], ongoing: [], finished: [] }, 'no backlog: the card is in the file\'s first column, before the heading');
    // The file still starts with the heading: no blank line was added.
    truthy(read(planOnly).startsWith('## To do\n'), `no backlog: the write added no blank line at the start (${JSON.stringify(read(planOnly).slice(0, 30))})`);
    // A bug goes on top, as in Backlog.
    const b = await cli('ONLY', ['add', 'A bug', '--type', 'bug']);
    eq([b.code, state(planOnly)['to-do']], [0, ['A bug', 'First card', 'Section']], `no backlog: a bug goes on top of the first column (${b.err})`);
    // --position and --section without a column: the first column too.
    const p = await cli('ONLY', ['add', 'Last', '--position', 'last']);
    eq([p.code, state(planOnly)['to-do']], [0, ['A bug', 'First card', 'Section', 'Last']], `no backlog: --position without a column is for the first column (${p.err})`);
    const s = await cli('ONLY', ['add', 'In the section', '--section', 'Section']);
    eq([s.code, state(planOnly)['to-do']], [0, ['A bug', 'First card', 'Section', 'Last', 'In the section']], `no backlog: --section without a column is for the first column (${s.err})`);
    // An EXPLICIT choice of a column that is missing is still an error.
    const error = await cli('ONLY', ['add', 'Wrong', '--column', 'backlog']);
    truthy(error.code !== 0 && error.err.includes('to-do'), `no backlog: --column backlog is an error that lists the file's columns (${error.err})`);
    eq(Object.values(state(planOnly)).flat().includes('Wrong'), false, 'no backlog: and no card was created');

    // CONTROL: with a Backlog it is the default, also when an own column comes first.
    const k = await cli('WITHBACKLOG', ['add', 'Goes to backlog']);
    eq([k.code, state(planWithBacklog)], [0, { inbox: [], backlog: ['Goes to backlog'], done: [] }], `no backlog: CONTROL with a Backlog in the file the card ends up there (${k.err})`);
  }

  // ── 8. A file that cannot be read says why ──
  {
    const t = await cli('BROKEN', ['list']);
    truthy(t.code !== 0 && t.err.includes('line 3 and line 5') && t.err.includes('## Archive column') && t.err.includes('"archive-column"') && t.err.includes('Rename one of them'),
      `unreadable: "## Archive" beside "## Archive column" reaches the user with lines, id and advice (${t.err})`);
    const d = await cli('DOUBLE', ['list']);
    truthy(d.code !== 0 && d.err.includes('line 3 and line 5') && d.err.includes('same column id'),
      `unreadable: two own headings with the same id reach the user with both lines (${d.err})`);
    // No write goes through on such a file, and it is untouched.
    const before = read(planBroken);
    const a = await cli('BROKEN', ['add', 'Must not be written']);
    eq([a.code !== 0, read(planBroken) === before], [true, true], 'unreadable: a write to the file is rejected and the file is untouched');
  }

  // ── 8a. A taken id: `## Done.` and `## Archive` are own columns ──
  {
    const b = await api('GET', '/api/board/SUFFIX');
    eq(b.data.columns.map(c => [c.id, c.name, c.custom]), [['backlog', 'Backlog', false], ['done-column', 'Done.', true], ['archive-column', 'Archive', true], ['done', 'Done', false]],
      'suffix: the file can be read, and the two headings are own columns with a suffix');
    // `done` and `Done` reach the built-in column, the name `Done.` and its id the own one.
    eq((await cli('SUFFIX', ['move', 's:a', 'Done.'])).code, 0, 'suffix: move with the name "Done."');
    eq(card(planSuffix, 's:a'), { col: 'done-column', started: null, done: null, isHeader: false }, 'suffix: the card is in "## Done." without a date');
    eq((await cli('SUFFIX', ['move', 's:a', 'Done'])).code, 0, 'suffix: move with the name "Done"');
    eq(card(planSuffix, 's:a'), { col: 'done', started: null, done: today, isHeader: false }, 'suffix: "Done" is the built-in column and adds the date');
    eq((await cli('SUFFIX', ['move', 's:a', 'done-column'])).code, 0, 'suffix: move with the id done-column');
    eq(card(planSuffix, 's:a'), { col: 'done-column', started: null, done: null, isHeader: false }, 'suffix: back in "## Done.", Completed gone');
    eq((await cli('SUFFIX', ['move', 's:a', 'done'])).code, 0, 'suffix: move with the id done');
    eq(card(planSuffix, 's:a')?.col, 'done', 'suffix: the id done is the built-in column');
    // Archive the card: the search tells the archive from the column "## Archive".
    eq((await cli('SUFFIX', ['archive', 's:a'])).code, 0, 'suffix: the card is archived from Done');
    const search = await cli('SUFFIX', ['search', 'Archive-needle', '--archive']);
    eq(search.code, 0, 'suffix: the search ran');
    const lines = search.out.split('\n').filter(l => l.includes('Archive-needle')).map(l => l.split('\t'));
    eq(lines.map(f => [f[1].split(' ')[0], f[3]]).sort(), [['archive', 'Archive-needle A'], ['archive-column', 'Archive-needle B']],
      `suffix: the hit in the column has archive-column, the hit in the archive has archive (${JSON.stringify(search.out)})`);
    eq((await cli('SUFFIX', ['list', '--column', 'Archive'])).out.includes('Archive-needle B'), true, 'suffix: wahss list --column Archive shows the column');
  }

  // ── 8b. Registering: a file with only an own column is a plan ──
  {
    const folder = resolve(dir, 'Free text');
    mkdirSync(folder, { recursive: true });
    const text = '# My plans\n\nBuy paper.\n\n## Notes\n';
    writeFileSync(resolve(folder, 'PLAN.md'), text, 'utf8');
    const r = await api('POST', '/api/projects', { dir: folder });
    eq([r.status, read(resolve(folder, 'PLAN.md')) === text], [201, true], `register: a file with only an own column is registered, and the file is untouched (${JSON.stringify(r.data)})`);
    const b = await api('GET', `/api/board/${encodeURIComponent(r.data?.project ?? 'Free text')}`);
    eq(b.data?.columns?.map(c => [c.id, c.custom]), [['notes', true]], 'register: the board shows the own column');
    // Every built-in column can be added, so the message says how. Not for a name that is only wrong.
    const missing = async (column: string) => (await api('POST', `/api/cards/${encodeURIComponent(r.data?.project ?? 'Free text')}`, { title: 'x', column })).data?.error ?? '';
    eq([/Add it with wahss column add doing$/.test(await missing('doing')), /there is no column "typo"/.test(await missing('typo')), /column add/.test(await missing('typo'))], [true, true, false],
      'missing column: a built-in one can be added, and the message says how');
    // CONTROL: without any ## heading the file is refused.
    const without = resolve(dir, 'Withoutcolumn');
    mkdirSync(without, { recursive: true });
    writeFileSync(resolve(without, 'PLAN.md'), '# My plans\n\nBuy paper.\n', 'utf8');
    const n = await api('POST', '/api/projects', { dir: without });
    eq([n.status, /no columns/.test(n.data?.error || '')], [422, true], 'register: CONTROL a file without a ## heading is refused');
  }

  // ── 9. Adding a column ──
  {
    const cardBefore = allIds(planK2);
    const a = await cli('K2', ['column', 'add', 'Klar för test 🧪', '--before', 'Done']);
    eq([a.code, a.out], [0, 'added\tklar-för-test\n'], `column add: an own name before Done (${a.err})`);
    truthy(read(planK2).includes('\n## Klar för test 🧪\n\n## Done\n'), `column add: the heading is on disk before Done (${JSON.stringify(read(planK2).slice(-120))})`);
    // Without --before: just before Done.
    const b = await cli('K2', ['column', 'add', 'Last']);
    eq([b.code, b.out, read(planK2).includes('\n## Last\n\n## Done\n')], [0, 'added\tlast\n', true], `column add: without --before an own column goes just before Done (${b.err})`);
    // A built-in name that is missing goes to its place: Doing before Done.
    const d = await cli('K2', ['column', 'add', 'Doing']);
    const order = Object.keys(state(planK2));
    eq([d.code, d.out, order.indexOf('doing') < order.indexOf('done'), order.indexOf('doing') > order.indexOf('backlog')], [0, 'added\tdoing\n', true, true],
      `column add: Doing, which was missing, goes between Backlog and Done (${d.err} ${JSON.stringify(order)})`);
    // An optional built-in one by its id, the form that older clients send.
    const w = await cli('K2', ['column', 'add', 'waiting']);
    eq([w.code, w.out, Object.keys(state(planK2)).includes('waiting')], [0, 'added\twaiting\n', true], `column add: wahss column add waiting (${w.err})`);
    const old = await api('POST', '/api/columns/K2', { columnId: 'later' });
    eq([old.status, Object.keys(state(planK2)).includes('later'), old.data.column], [200, true, { id: 'later', name: 'Later', custom: false }], 'column add: the columnId of an old client works');
    eq(allIds(planK2), cardBefore, 'column add: five additions changed no card');

    // Rejections: the file is untouched after each.
    const before = read(planK2);
    for (const [body, status, what] of [
      [{ name: 'Ready for deploy' }, 409, 'a name that exists'],
      [{ name: 'Two\nlines' }, 400, 'line-break'],
      [{ name: '# Heading' }, 400, 'a # at the start'],
      [{ name: '<b>Fet</b>' }, 400, 'HTML'],
      [{ columnId: 'backlog' }, 400, 'columnId for Backlog'],
      [{ name: 'X', before: 'missing' }, 400, 'an unknown before'],
    ] as [Record<string, unknown>, number, string][]) {
      const r = await api('POST', '/api/columns/K2', body);
      eq([r.status, typeof r.data?.error, read(planK2) === before], [status, 'string', true], `column add: ${what} gives ${status} and the file is untouched`);
    }
    const cliError = await cli('K2', ['column', 'add', 'Two\nlines']);
    truthy(cliError.code !== 0 && cliError.err.includes('single line') && read(planK2) === before, `column add: the CLI shows why the name is rejected (${cliError.err})`);
    // A name whose id is taken: POST and PATCH give the column the id with the suffix.
    const archive = await api('POST', '/api/columns/K2', { name: 'Archive' });
    eq([archive.status, archive.data?.column], [200, { id: 'archive-column', name: 'Archive', custom: true }], `column add: the name Archive gives the column archive-column (${archive.data?.error})`);
    const again = await api('POST', '/api/columns/K2', { name: 'Archive column' });
    eq([again.status, /'archive-column' already exists/.test(again.data?.error || '')], [409, true], 'column add: "Archive column" beside "## Archive" gives 409 on the id');
    const renamed = await api('PATCH', '/api/columns/K2/archive-column', { name: 'Done.' });
    eq([renamed.status, renamed.data?.column, renamed.data?.previousId], [200, { id: 'done-column', name: 'Done.', custom: true }, 'archive-column'], `column rename: to the name "Done." gives done-column (${renamed.data?.error})`);
    const removed = await api('DELETE', `/api/columns/K2/${encodeURIComponent('Done.')}`);
    eq([removed.status, Object.keys(state(planK2)).includes('done-column'), Object.keys(state(planK2)).includes('done')], [200, false, true], 'column delete: "Done." deletes the own column, never Done');
    eq(allIds(planK2), cardBefore, 'column add: the names with a taken id changed no card');
  }

  // ── 10. Renaming an own column; the UI state follows ──
  {
    // Hidden and collapsed columns, for K2 and for another project with the same id.
    const patch = { hiddenCols: { K2: ['empty-own', 'later'], OTHER: ['empty-own'] }, collapsedCols: { K2: ['ready-for-deploy', 'empty-own'], OTHER: ['ready-for-deploy'] } };
    eq((await api('PUT', '/api/ui-state', { patch })).status, 200, 'column rename: the UI state is prepared');
    const before = read(planK2);
    const r = await cli('K2', ['column', 'rename', 'ready-for-deploy', 'Ready to ship']);
    eq([r.code, r.out], [0, 'renamed\tready-for-deploy\t→ ready-to-ship\tReady to ship\n'], `column rename: an own column is renamed (${r.err})`);
    truthy(r.err.includes('ready-to-ship') && r.err.includes('was ready-for-deploy'), `column rename: the CLI says that the id is new (${r.err})`);
    eq(read(planK2), before.replace('## Ready for deploy', '## Ready to ship'), 'column rename: exactly the heading line was replaced on disk');
    eq([state(planK2)['ready-to-ship'], 'ready-for-deploy' in state(planK2), card(planK2, 'r:1')?.col], [['Card R'], false, 'ready-to-ship'], 'column rename: the card is under the new id');
    // By name, and the UI state follows every time.
    const r2 = await cli('K2', ['column', 'rename', 'Empty own', 'Proofreading']);
    eq([r2.code, Object.keys(state(planK2)).includes('proofreading')], [0, true], `column rename: the column is given by name (${r2.err})`);
    const ui = (await api('GET', '/api/ui-state')).data;
    eq([ui.hiddenCols.K2, ui.collapsedCols.K2], [['proofreading', 'later'], ['ready-to-ship', 'proofreading']], 'column rename: the project\'s hidden and collapsed columns have the new ids');
    eq([ui.hiddenCols.OTHER, ui.collapsedCols.OTHER], [['empty-own'], ['ready-for-deploy']], 'column rename: another project\'s columns with the same id are untouched');

    // The old id no longer exists: a write with it fails loudly and the card stays. It never
    // ends up in another column.
    const after = read(planK2);
    const m = await cli('K2', ['move', 'a:1', 'ready-for-deploy']);
    truthy(m.code !== 0 && m.err.includes('ready-for-deploy') && m.err.includes('ready-to-ship'), `column rename: wahss move to the old id is an error that lists the new ones (${m.err})`);
    const p = await api('PATCH', '/api/cards/K2/a%3A1', { column: 'ready-for-deploy' });
    eq([p.status, card(planK2, 'a:1')?.col], [400, 'backlog'], 'column rename: PATCH with the old id gives 400 and the card stays');
    const add = await api('POST', '/api/cards/K2', { title: 'To old id', column: 'ready-for-deploy' });
    eq(add.status, 400, 'column rename: POST of a card with the old id gives 400');
    const batch = await api('POST', '/api/apply/K2', { ops: [{ op: 'move', id: 'a:1', column: 'ready-for-deploy' }] });
    eq(batch.status, 400, 'column rename: a batch with the old id gives 400');
    // An old client's picture of the board: the layout has the old column id.
    const b = await api('GET', '/api/board/K2');
    const oldLayout = b.data.columns.map(c => ({ id: c.id === 'ready-to-ship' ? 'ready-for-deploy' : c.id, cards: c.cards.map(k => ({ id: k.id })) }));
    const put = await api('PUT', '/api/board/K2', { columns: oldLayout, mtime: b.data.mtime });
    eq([put.status, read(planK2) === after], [400, true], 'column rename: a layout with the old column id gives 400 and the file is untouched');
    // CONTROL: the same layout with the new id goes through, so the 400 came from the id.
    const put2 = await api('PUT', '/api/board/K2', { columns: b.data.columns.map(c => ({ id: c.id, cards: c.cards.map(k => ({ id: k.id })) })), mtime: b.data.mtime });
    eq(put2.status, 200, 'column rename: CONTROL the same layout with the new id is written');
    // A web client with an old mtime gets 409.
    const stale = await api('PATCH', '/api/columns/K2/ready-to-ship', { name: 'Newer', mtime: 1 });
    eq([stale.status, Object.keys(state(planK2)).includes('ready-to-ship')], [409, true], 'column rename: a client with an old mtime gets 409');

    // Rejections: the file is untouched after each.
    const untouched = read(planK2);
    for (const [id, name, status, what] of [
      ['backlog', 'Queue', 400, 'a built-in column'],
      ['done', 'Finished', 400, 'Done'],
      ['ready-to-ship', 'Proofreading', 409, 'a taken id'],
      ['ready-to-ship', 'Done', 400, 'a built-in name'],
      ['ready-to-ship', 'Two\nlines', 400, 'line-break'],
      ['ready-to-ship', '# Heading', 400, 'a # at the start'],
      ['no-such', 'X', 404, 'a column that does not exist'],
    ] as [string, string, number, string][]) {
      const x = await api('PATCH', `/api/columns/K2/${encodeURIComponent(id)}`, { name });
      eq([x.status, typeof x.data?.error, read(planK2) === untouched], [status, 'string', true], `column rename: ${what} gives ${status} and the file is untouched`);
    }
    const uiAfter = (await api('GET', '/api/ui-state')).data;
    eq([uiAfter.hiddenCols.K2, uiAfter.collapsedCols.K2], [['proofreading', 'later'], ['ready-to-ship', 'proofreading']], 'column rename: a rejected rename does not touch the UI state');
    // An unknown field from the CLI is rejected, as on every other route.
    const unknown = await api('PATCH', '/api/columns/K2/ready-to-ship', { name: 'X', color: 'red' }, { 'X-Wahss-Client': 'cli' });
    eq([unknown.status, read(planK2) === untouched], [400, true], 'column rename: an unknown field from the CLI gives 400');
  }

  // ── 10b. A rename with handwritten cards (derived ids) ──
  {
    const old = 'ready:legacy:0:sketch';
    eq(card(planHand, old)?.col, 'ready', 'derived id: CONTROL the card\'s id contains the column\'s');
    const lock = await api('POST', '/api/lock', { project: 'HAND', cardId: old, locker: 'ui-e2e' });
    eq(lock.status, 200, 'derived id: the card is open in a panel');
    // A queued change of the card lands before the rename.
    eq((await api('POST', '/api/pause/HAND', { ttlSeconds: 600, holder: 'column-e2e-hand' })).status, 200, 'derived id: the project is paused');
    try {
      const queued = await api('POST', '/api/apply/HAND', { ops: [{ op: 'edit', id: 'ready:legacy:1:build', body: 'text from the queue' }] }, { 'X-Wahss-Defer': '1', 'X-Wahss-Client': 'chat' });
      eq(queued.status, 202, `derived id: the change is queued (${JSON.stringify(queued.data)})`);
    } finally { await api('DELETE', '/api/pause/HAND'); }
    const r = await cli('HAND', ['column', 'rename', 'ready', 'Finished']);
    eq([r.code, state(planHand)], [0, { backlog: ['Sketch'], finished: ['Sketch', 'Build'], done: [] }], `derived id: the rename goes through (${r.err})`);
    truthy(read(planHand).includes('### Build\ntext from the queue\n'), `derived id: the queued change landed on its card before the rename (${read(planHand)})`);
    // The old id does not exist: every write with it is an error.
    const before = read(planHand);
    const id = encodeURIComponent(old);
    const lockId = { 'X-Wahss-Lock-Id': lock.data?.lock?.lockId };
    for (const [what, answer] of [
      ['the panel\'s save', await api('PATCH', `/api/cards/HAND/${id}`, { description: 'wrong card' }, lockId)],
      ['deletion', await api('DELETE', `/api/cards/HAND/${id}`, undefined, lockId)],
      ['the batch\'s move', await api('POST', '/api/apply/HAND', { ops: [{ op: 'move', id: old, column: 'done' }] }, lockId)],
    ] as [string, { status: number; data: any }][]) {
      eq([answer.status >= 400 && answer.status < 500, typeof answer.data?.error, read(planHand) === before], [true, 'string', true], `derived id: ${what} with the old id is an error and the file is untouched (${answer.status} ${JSON.stringify(answer.data?.error)})`);
    }
    const move = await cli('HAND', ['move', old, 'done']);
    eq([move.code, read(planHand) === before], [1, true], `derived id: wahss move with the old id is an error (${move.err})`);
    await api('DELETE', `/api/lock/${lock.data?.lock?.lockId}`);
  }

  // ── 11. Deleting a column ──
  {
    const before = read(planK2);
    for (const [id, status, del, what] of [
      ['ready-to-ship', 409, 'column-has-cards', 'a column with cards'],
      ['notes', 409, 'Free prose that looks empty on the board.', 'a column with text below the heading'],
      ['backlog', 400, 'column-protected', 'Backlog'],
      ['done', 400, 'column-protected', 'Done'],
      ['no-such', 404, 'does not exist', 'a column that does not exist'],
    ] as [string, number, string, string][]) {
      const r = await api('DELETE', `/api/columns/K2/${encodeURIComponent(id)}`);
      eq([r.status, `${r.data?.code} ${r.data?.error}`.includes(del), read(planK2) === before], [status, true, true], `column delete: ${what} gives ${status} and the file is untouched (${r.data?.error})`);
    }
    const cliError = await cli('K2', ['column', 'delete', 'Notes']);
    truthy(cliError.code !== 0 && cliError.err.includes('Free prose that looks empty on the board.') && read(planK2) === before, `column delete: the CLI shows the text that is in the way (${cliError.err})`);

    // An empty own column, and one with only a comment: deleted, the cards untouched.
    const cardBefore = allIds(planK2);
    const uiBefore = (await api('GET', '/api/ui-state')).data;
    eq([uiBefore.hiddenCols.K2, uiBefore.collapsedCols.K2], [['proofreading', 'later'], ['ready-to-ship', 'proofreading']], 'column delete: CONTROL the column is hidden and collapsed');
    const d1 = await cli('K2', ['column', 'delete', 'Proofreading']);
    eq([d1.code, d1.out, 'proofreading' in state(planK2)], [0, 'deleted\tproofreading\n', false], `column delete: an empty own column is deleted, given by name (${d1.err})`);
    const d2 = await cli('K2', ['column', 'delete', 'only-comment']);
    eq([d2.code, 'only-comment' in state(planK2)], [0, false], `column delete: a column with only a comment is deleted (${d2.err})`);
    const d3 = await cli('K2', ['column', 'delete', 'later']);
    eq([d3.code, 'later' in state(planK2)], [0, false], `column delete: an optional built-in one is deleted (${d3.err})`);
    const uiAfter = (await api('GET', '/api/ui-state')).data;
    eq([uiAfter.hiddenCols.K2, uiAfter.collapsedCols.K2, uiAfter.hiddenCols.OTHER], [[], ['ready-to-ship'], ['empty-own']], 'column delete: it is no longer marked as hidden and collapsed, other projects are untouched');
    eq(allIds(planK2), cardBefore, 'column delete: no card changed');
    truthy(read(planK2).includes('Free prose that looks empty on the board.') && read(planK2).includes('### Card R'), 'column delete: the prose and the cards in the other columns are still there');
  }

  // ── 12. A pause: the column routes give 423, and a queued write lands BEFORE a later rename
  // ──
  {
    const pause = await api('POST', '/api/pause/PAUSE', { ttlSeconds: 600, holder: 'column-e2e-holder' });
    eq(pause.status, 200, 'pause: the project is paused');
    const before = read(planPause);
    try {
      for (const [method, path, body, what] of [
        ['POST', '/api/columns/PAUSE', { name: 'New' }, 'add'],
        ['PATCH', '/api/columns/PAUSE/ready-for-deploy', { name: 'Other' }, 'rename'],
        ['DELETE', '/api/columns/PAUSE/empty-own', undefined, 'delete'],
      ] as [string, string, unknown, string][]) {
        const r = await api(method, path, body);
        eq([r.status, Boolean(r.data?.pause), read(planPause) === before], [423, true, true], `pause: column ${what} gives 423 during a pause and the file is untouched`);
      }
      // A write to the own column is queued during the pause.
      const queued = await api('POST', '/api/apply/PAUSE', { ops: [{ op: 'move', id: 'a:1', column: 'ready-for-deploy' }] }, { 'X-Wahss-Defer': '1', 'X-Wahss-Client': 'chat' });
      eq([queued.status, read(planPause) === before], [202, true], `pause: the move to the own column is queued (${JSON.stringify(queued.data)})`);
    } finally {
      // Release the pause AFTER the assertions, and always: one that is left on locks every
      // later write.
      await api('DELETE', '/api/pause/PAUSE');
    }
    // The rename comes after the pause is released. The queue is emptied first, so the queued
    // card is already in the column when it changes its name.
    const r = await api('PATCH', '/api/columns/PAUSE/ready-for-deploy', { name: 'Ready to ship' });
    eq(r.status, 200, `pause: the rename goes through when the pause is released (${JSON.stringify(r.data?.error)})`);
    eq([card(planPause, 'a:1')?.col, state(planPause)['ready-to-ship'].sort(), state(planPause).backlog], ['ready-to-ship', ['Card A', 'Card R'], []],
      'pause: the queued move landed in the column BEFORE the rename and followed it');
  }
} finally {
  if (server) server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\ncolumn-e2e-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
