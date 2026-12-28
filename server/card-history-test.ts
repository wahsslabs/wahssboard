// The write history per card (card-history.ts): a move from the CLI, a move in the UI, what
// archiving removes, and that the log is a file of its own that never touches PLAN.md or
// PLAN-ARCHIVE.md. Plain node, run by `npm test`.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  appendEvent, purgeCard, translateCardIds, readEvents, writerFromReq, CLIENT_WRITERS,
  readTerminalEvents, recentTerminalEvents,
} from './card-history.ts';

let failed = 0;
let passed = 0;

function eq(got, expected, label) {
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  if (ok) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}`);
    console.log(`  expected: ${JSON.stringify(expected)}`);
    console.log(`  got:      ${JSON.stringify(got)}`);
  }
}

function truthy(v, label) {
  if (v) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`);
  }
}

// A temporary log per run.
const LOG = resolve(tmpdir(), `card-history-test-${process.pid}-${Date.now()}.jsonl`);
function cleanup() {
  for (const p of [LOG, LOG + '.tmp']) {
    if (existsSync(p)) rmSync(p);
  }
}
cleanup();

// ── writerFromReq: who wrote (me, code, chat, cowork) ──
eq(writerFromReq({ headers: { 'x-wahss-client': 'cli' } }), 'code', 'writer: cli → code');
eq(writerFromReq({ headers: { 'x-wahss-client': 'chat' } }), 'chat', 'writer: chat → chat');
// The Cowork skill writes through REST. Without this it would be logged as 'me' and look like
// the user's own drags, which is just the case the log is for.
eq(writerFromReq({ headers: { 'x-wahss-client': 'cowork' } }), 'cowork', 'writer: cowork → cowork');
eq(writerFromReq({ headers: {} }), 'me', 'writer: the UI (no header) → me');
eq(writerFromReq({ headers: { 'x-wahss-client': 'other' } }), 'me', 'writer: an unknown client → me');
// Every channel that writes on its own needs a value of its own, or "who touched the card" has
// no answer. All of them are checked, so that merging two fails here.
{
  const all = ['cli', 'chat', 'cowork'].map(c => writerFromReq({ headers: { 'x-wahss-client': c } }));
  eq(new Set(all).size, 3, 'writer: cli/chat/cowork give three DIFFERENT values');
}

// ── (1) A move from the CLI: writer=code, from→to ──
appendEvent({
  project: 'Demo', cardId: 'CARD-A', title: 'Card A',
  action: 'move', writer: writerFromReq({ headers: { 'x-wahss-client': 'cli' } }),
  from: 'backlog', to: 'doing',
}, LOG);

let evts = readEvents(LOG);
eq(evts.length, 1, '(1) move: one line written');
eq(evts[0].writer, 'code', '(1) move: writer=code for the CLI');
eq(evts[0].action, 'move', '(1) move: action=move');
eq([evts[0].from, evts[0].to], ['backlog', 'doing'], '(1) move: from→to is kept');
truthy(evts[0].ts, '(1) move: ts is filled in by itself');

// ── (2) A move in the UI: writer=me ──
appendEvent({
  project: 'Demo', cardId: 'CARD-A', title: 'Card A',
  action: 'move', writer: writerFromReq({ headers: {} }),
  from: 'doing', to: 'review',
}, LOG);
evts = readEvents(LOG);
eq(evts.length, 2, '(2) UI move: the second line appended');
eq(evts[1].writer, 'me', '(2) UI move: writer=me');

// ── An edit carries the changed fields ──
appendEvent({
  project: 'Demo', cardId: 'CARD-A', title: 'Card A (new name)',
  action: 'edit', writer: 'me', fields: ['title', 'value'],
}, LOG);
evts = readEvents(LOG);
eq(evts[2].fields, ['title', 'value'], 'edit: the list of fields is kept');

// An event for ANOTHER card, for the selective purge below.
appendEvent({
  project: 'Demo', cardId: 'CARD-B', title: 'Card B',
  action: 'create', writer: 'code',
}, LOG);
// An event in ANOTHER project with the same cardId: must NOT be purged.
appendEvent({
  project: 'Other', cardId: 'CARD-A', title: 'Collision-id in other project',
  action: 'create', writer: 'me',
}, LOG);
eq(readEvents(LOG).length, 5, 'setup: five events in all before the purge');

// ── (3) Archiving a card purges its lines ──
const removed = purgeCard('Demo', 'CARD-A', LOG);
eq(removed, 3, '(3) purge: three CARD-A lines removed (2 move + 1 edit)');
evts = readEvents(LOG);
eq(evts.length, 2, '(3) purge: only CARD-B and the other project\'s line left');
truthy(evts.every(e => !(e.project === 'Demo' && e.cardId === 'CARD-A')),
  '(3) purge: no Demo/CARD-A lines left');
truthy(evts.some(e => e.project === 'Other' && e.cardId === 'CARD-A'),
  '(3) purge: another project\'s CARD-A is NOT touched (the key is project + cardId)');
truthy(evts.some(e => e.project === 'Demo' && e.cardId === 'CARD-B'),
  '(3) purge: Demo/CARD-B is not touched');

// ── (4) The log is a JSONL file of its own ──
// Its default path is in the server's own logs folder, never in a project.
import { DEFAULT_LOG_PATH } from './card-history.ts';
truthy(DEFAULT_LOG_PATH.replace(/\\/g, '/').endsWith('/logs/card-history.jsonl'),
  '(4) format: the log is logs/card-history.jsonl of the server (not in PLAN.md or PLAN-ARCHIVE.md)');
// Every line can be parsed on its own.
truthy(readEvents(LOG).every(e => typeof e === 'object'),
  '(4) format: every line is JSON on its own');

eq(purgeCard('No-such', 'X', LOG), 0, 'purge: an unknown card → 0 removed, no crash');

// ── (5) diffColumnMoves: moves by drag and drop ──
// A drag sends the whole layout (PUT /api/board) and not a PATCH, so the moves have to be
// found by comparing it with the old one.
import { diffColumnMoves } from './card-history.ts';
{
  const oldCols = [
    { id: 'doing', cards: [{ id: 'c1', title: 'Card one' }, { id: 'c2', title: 'Card two' }] },
    { id: 'review', cards: [{ id: 'c3', title: 'Card three' }] },
    { id: 'backlog', cards: [{ id: 'h1', title: 'Section', isHeader: true }] },
  ];
  // c1 moves from doing to done, c2 stays in doing in another place, c3 moves from review to
  // doing, and the heading h1 moves but must be ignored.
  const newCols = [
    { id: 'doing', cards: [{ id: 'c2' }, { id: 'c3' }] },
    { id: 'review', cards: [] },
    { id: 'done', cards: [{ id: 'c1' }] },
    { id: 'backlog', cards: [] },
    { id: 'pausat', cards: [{ id: 'h1' }] },
  ];
  const moves = diffColumnMoves(oldCols, newCols);
  eq(moves.length, 2, '(5) diff: two real column moves (c1, c3)');
  eq(moves.find(m => m.cardId === 'c1'), { cardId: 'c1', title: 'Card one', from: 'doing', to: 'done' },
    '(5) diff: c1 doing→done with its title');
  eq(moves.find(m => m.cardId === 'c3'), { cardId: 'c3', title: 'Card three', from: 'review', to: 'doing' },
    '(5) diff: c3 review→doing');
  truthy(!moves.some(m => m.cardId === 'c2'), '(5) diff: a new place in the same column (c2) is NOT logged');
  truthy(!moves.some(m => m.cardId === 'h1'), '(5) diff: a heading (h1) is ignored');
}
eq(diffColumnMoves(null, null), [], '(5) diff: null as input → [] without a crash');

// ── (6) The purge does NOT follow a chain of renames ──
// Older logs have `previousId` links from the time when a new title gave a new id. Following
// them is wrong: an id could be used again, and then the link points to ANOTHER card whose
// lines would be purged too. Lines with such a link stay under their own id.
{
  appendEvent({
    project: 'Demo', cardId: 'OLD-ID', title: 'Old title',
    action: 'create', writer: 'code',
  }, LOG);
  appendEvent({
    project: 'Demo', cardId: 'OLD-ID', title: 'Old title',
    action: 'move', writer: 'me', from: 'backlog', to: 'doing',
  }, LOG);
  // A rename as it was logged then: under the NEW id, with previousId = the old one.
  appendEvent({
    project: 'Demo', cardId: 'NEW-ID', title: 'New title',
    action: 'edit', writer: 'me', fields: ['title'], previousId: 'OLD-ID',
  }, LOG);
  appendEvent({
    project: 'Demo', cardId: 'NEW-ID', title: 'New title',
    action: 'move', writer: 'me', from: 'doing', to: 'review',
  }, LOG);
  const before = readEvents(LOG).filter(e => e.project === 'Demo'
    && (e.cardId === 'OLD-ID' || e.cardId === 'NEW-ID'));
  eq(before.length, 4, '(6) setup: four lines over the old and the new id before the purge');

  const removed6 = purgeCard('Demo', 'NEW-ID', LOG);
  eq(removed6, 2, '(6) purge: only NEW-ID\'s two lines removed');
  const left = readEvents(LOG).filter(e => e.project === 'Demo' && e.cardId === 'OLD-ID');
  eq(left.length, 2, '(6) purge: OLD-ID\'s lines stay, a previousId link is not followed');
  eq(readEvents(LOG).filter(e => e.project === 'Demo' && e.cardId === 'NEW-ID').length, 0,
    '(6) purge: no NEW-ID lines left');
  truthy(readEvents(LOG).some(e => e.project === 'Demo' && e.cardId === 'CARD-B'),
    '(6) purge: Demo/CARD-B is not touched');
  purgeCard('Demo', 'OLD-ID', LOG); // so that later blocks start clean
}

// ── (7) Archive and delete events survive the purge ──
// They answer "who took the card away", so they must not be removed by the very operation that
// wrote them. They are kept for a limited time; the card's move and edit lines are purged as
// usual.
{
  appendEvent({
    project: 'Retention', cardId: 'CARD-T', title: 'Terminal-test-card',
    action: 'move', writer: 'me', from: 'backlog', to: 'doing',
  }, LOG);
  appendEvent({
    project: 'Retention', cardId: 'CARD-T', title: 'Terminal-test-card',
    action: 'archive', writer: 'code',
  }, LOG);
  const before7 = readEvents(LOG).filter(e => e.project === 'Retention' && e.cardId === 'CARD-T');
  eq(before7.length, 2, '(7) setup: move + archive written for CARD-T');

  const removed7 = purgeCard('Retention', 'CARD-T', LOG);
  eq(removed7, 1, '(7) purge: only the move line counts as removed (the archive event is kept)');
  const after7 = readEvents(LOG).filter(e => e.project === 'Retention' && e.cardId === 'CARD-T');
  eq(after7.length, 1, '(7) purge: one line left for CARD-T');
  eq(after7[0].action, 'archive', '(7) purge: the line left IS the archive event, not the move');
  truthy(!readEvents(LOG).some(e => e.project === 'Retention' && e.cardId === 'CARD-T' && e.action === 'move'),
    '(7) purge: the move line is really gone');
}

// ── (8) An expired archive or delete line is removed by ANY purge ──
// Not only by one for the same card. `ts` is set in the event, so the clock need not be faked:
// a date from the year 2000 is always too old.
{
  appendEvent({
    project: 'Retention', cardId: 'CARD-OLD', title: 'Ancient archiving',
    action: 'archive', writer: 'me', ts: '2000-01-01T00:00:00.000Z',
  }, LOG);
  truthy(readEvents(LOG).some(e => e.project === 'Retention' && e.cardId === 'CARD-OLD'),
    '(8) setup: the old line is there before anything is pruned');

  // Purge an unrelated card: the expired line still has to go.
  purgeCard('Retention', 'CARD-NOT-THERE', LOG);
  truthy(!readEvents(LOG).some(e => e.project === 'Retention' && e.cardId === 'CARD-OLD'),
    '(8) prune: a very old archive line is removed by an UNRELATED purge');
}

// A RECENT line must not be pruned. It is written as one hour old: with the current time, test
// (10) below with its window of 0 hours could run in the same millisecond and fail now and
// then.
const AN_HOUR_AGO = new Date(Date.now() - 60 * 60 * 1000).toISOString();
{
  appendEvent({
    project: 'Retention', cardId: 'CARD-NEW', title: 'Fresh archiving',
    action: 'archive', writer: 'me', ts: AN_HOUR_AGO,
  }, LOG);
  purgeCard('Retention', 'CARD-OTHER-AGAIN', LOG);
  truthy(readEvents(LOG).some(e => e.project === 'Retention' && e.cardId === 'CARD-NEW'),
    '(8b) prune: a recent line survives another purge (not expired)');
}

// ── (9) readTerminalEvents: what wahss history and /api/board read ──
{
  const all = readTerminalEvents({ project: 'Retention', logPath: LOG });
  truthy(all.some(e => e.cardId === 'CARD-T'), '(9) readTerminalEvents: finds the archive event of CARD-T');
  truthy(all.some(e => e.cardId === 'CARD-NEW'), '(9) readTerminalEvents: finds the archive event of CARD-NEW');
  truthy(!all.some(e => e.cardId === 'CARD-OLD'), '(9) readTerminalEvents: the pruned line is gone');
  truthy(all.every(e => e.project === 'Retention'), '(9) readTerminalEvents: only the right project');
  truthy(all.every(e => ['archive', 'delete'].includes(e.action)),
    '(9) readTerminalEvents: only archive and delete (move and edit are filtered out)');

  const recent = readTerminalEvents({ project: 'Retention', sinceIso: '2020-01-01T00:00:00.000Z', logPath: LOG });
  truthy(recent.some(e => e.cardId === 'CARD-NEW'), '(9) since: a recent line after 2020 is included');
  truthy(!recent.some(e => e.cardId === 'CARD-OLD'), '(9) since: a line from the year 2000 is filtered out (and already pruned)');

  eq(readTerminalEvents({ project: 'Project-not-there', logPath: LOG }).length, 0,
    '(9) readTerminalEvents: an unknown project → an empty list, no crash');
}

// ── (10) recentTerminalEvents: the last 24 hours, for /api/board ──
// The line for CARD-NEW is recent, so it is in any reasonable window, and a window of 0 hours
// leaves it out.
{
  const within24h = recentTerminalEvents('Retention', { logPath: LOG });
  truthy(within24h.some(e => e.cardId === 'CARD-NEW'), '(10) recentTerminalEvents: a recent archive event is shown within 24 h');

  const zero = recentTerminalEvents('Retention', { hours: 0, logPath: LOG });
  truthy(!zero.some(e => e.cardId === 'CARD-NEW'),
    '(10) recentTerminalEvents: a window of 0 hours leaves out a line written just before the call');
}

// ── CLIENT_WRITERS: one list, two users ──
// writerFromReq answers "who was it" and isAgentClient (index.ts) "did it write on its own".
// They must know the same clients, so they share a list, and the literal copy here makes a
// change to it deliberate.
eq(CLIENT_WRITERS, { cli: 'code', terminal: 'terminal', chat: 'chat', cowork: 'cowork' },
  'client-writers: the list is the expected one (a new client needs a deliberate change)');

// Every entry gives its own writer value and does not become 'me', so writerFromReq really
// reads the list.
for (const [client, expected] of Object.entries(CLIENT_WRITERS)) {
  eq(writerFromReq({ headers: { 'x-wahss-client': client } }), expected,
    `client-writers: ${client} → ${expected} comes from the list`);
}
// CONTROL: everything outside the list is 'me'.
eq(writerFromReq({ headers: { 'x-wahss-client': 'not-in-the-list' } }), 'me',
  'client-writers: a client outside the list becomes me');

// translateCardIds (used by the repair): one translation per line in the right project, never
// a chain, and broken lines are kept word for word.
{
  const dir = resolve(tmpdir(), `wahss-translate-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const log = resolve(dir, 'card-history.jsonl');
  writeFileSync(log, [
    JSON.stringify({ project: 'P', cardId: 'a', action: 'create' }),
    JSON.stringify({ project: 'P', cardId: 'b', action: 'create' }),
    JSON.stringify({ project: 'Q', cardId: 'a', action: 'create' }),
    '{broken line',
  ].join('\n') + '\n', 'utf8');
  // a→b and b→c: a chain would have turned a into c.
  const r = translateCardIds('P', new Map([['a', 'b'], ['b', 'c']]), log);
  eq(r, { translated: 2 }, 'translate: two lines translated');
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  eq(lines.map(l => { try { const o = JSON.parse(l); return `${o.project}:${o.cardId}`; } catch { return l; } }),
    ['P:b', 'P:c', 'Q:a', '{broken line'],
    'translate: one translation per line (no chain), another project untouched, a broken line kept');
  eq(translateCardIds('P', new Map([['x', 'y']]), log), { translated: 0 }, 'translate: nothing to translate → 0');

  // Only the LIVING card's lines: those after the last archive or delete for the same id. The
  // lines before belong to an earlier card with the same id and stay, or the history would say
  // that the living card was archived.
  writeFileSync(log, [
    { project: 'P', cardId: 'h', action: 'create', n: 1 },
    { project: 'P', cardId: 'h', action: 'archive', n: 2 },
    { project: 'P', cardId: 'h', action: 'create', n: 3 },
    { project: 'P', cardId: 'h', action: 'delete', n: 4 },
    { project: 'P', cardId: 'h', action: 'move', n: 5 },
    { project: 'P', cardId: 'h', action: 'edit', n: 6 },
    { project: 'Q', cardId: 'h', action: 'archive', n: 7 },
  ].map(o => JSON.stringify(o)).join('\n') + '\n', 'utf8');
  eq(translateCardIds('P', new Map([['h', 'new']]), log), { translated: 2 }, 'translate: two lines after the last archive event');
  eq(readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)).map(o => `${o.n}:${o.cardId}`),
    ['1:h', '2:h', '3:h', '4:h', '5:new', '6:new', '7:h'],
    'translate: lines up to and including the last archive event stay; another project\'s does not count');
  eq(translateCardIds('P', new Map([['a', 'b']]), resolve(dir, 'no-such.jsonl')), { translated: 0 },
    'translate: no log → 0, no error');
  rmSync(dir, { recursive: true, force: true });
}

cleanup();

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
