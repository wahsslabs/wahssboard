// Tests of the plain modules under src/lib/ (the rest of api.ts is in unit-test.ts). They
// are here, among the server's tests, because the client has no test runner of its own. The
// modules use neither React nor a DOM, so Node is enough, and localStorage is replaced by a
// fake.
//
// Without a language set, the interface is Swedish. Expected texts are therefore from
// src/i18n/sv.json.
//
// Run by `npm run test:fast`.

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DRAFT_FIELDS, readDraft, removeDraft, draftEdits, saveDraft, dropLanded, persistDraft,
} from '../src/lib/drafts.ts';
import { cardKey } from '../src/lib/cardKey.ts';
import { openNewCard, setFailure, failureIn, subscribeFailures, MAX_NEW_CARDS } from '../src/lib/newCardDrafts.ts';
import { onShown } from '../src/lib/onShown.ts';
import { subscribeUiState, saveDoneKeep, pushUiPatch } from '../src/lib/uiState.ts';
import { missingPlanPath, failedRead, oneAtATime } from '../src/lib/boardRead.ts';
import { stayFor, SHOW_AFTER_MS, STAY_MS } from '../src/lib/loading.ts';
import * as pendingSaves from '../src/lib/pendingSaves.ts';
import * as api from '../src/lib/api.ts';
import { patchCard, getBoard, saveBoard, archiveCard, deleteCard, createColumn, renameColumn, __setPauseTimingForTest, __resetQueuesForTest } from '../src/lib/api.ts';
import { EDIT_FIELDS, shown, setField, unsaved, clashes, keepMine, takeTheirs, afterSave, toUpdates, textField, isMarkdownCard, type Edits } from '../src/lib/cardEdits.ts';
import { closeCard, createCardSaver, findCard } from '../src/lib/cardSave.ts';
import { sanitizeHtml } from './html-sanitize.ts';
import { askForLock, writeWithLock, __setLockTimingForTest } from '../src/lib/cardLock.ts';
import { caretAfterRewrite } from '../src/lib/caret.ts';
import { columnActions, columnPlaces, columnNameProblem, columnErrorText, type ColumnOp } from '../src/lib/columnForm.ts';
import { canCollapse, columnRow, hiddenOnBoard, rightIds, scrollToShow } from '../src/lib/columnRow.ts';
import { dropPlace, type DropPlace } from '../src/lib/columnDrop.ts';
import { dropAgain } from '../src/lib/dropAgain.ts';
import { withUnknownOption, typeOptions } from '../src/lib/fieldLabels.ts';
import { t, tn } from '../src/lib/i18n.ts';

import {
  readDismissed, dismissIds, visibleFailures, writerLabel, describeOps, failureReason,
} from '../src/lib/queueBanner.ts';
import { mergePoll, mergeWriteResponse } from '../src/lib/boardMerge.ts';
import { NO_NAMES, readTeam, nameOf, renameOp, agentName, genitive, lastWriterOf, openCardsOf, teamErrorText } from '../src/lib/team.ts';
import { NEWEST, shortTime, authorOf, editableComment, oneLine } from '../src/lib/comments.ts';
import { getRows, updateRows } from '../src/lib/rowStore.ts';
import { write, open, send, drop, hasUnsent, onlyOnWay, looseTexts, inFile, newTextId, rowOf, sendable, toChange, slotKind, slotKey, onlyUnseen, type Kind, type Rows, type Slot } from '../src/lib/rowEdits.ts';
import { assignedPanelOptions, assignedFilterOptions, assignedDefaultOptions, assignedEntry, assignedOnCard, assignedForNew } from '../src/lib/assigned.ts';
import { orderProjects, isPinned, pin, unpin, resolveCurrent, projectToShow, projectInHash, searchProjects, countHiddenTabs, revealTab } from '../src/lib/projectTabs.ts';
import { anchoredPosition } from '../src/lib/useAnchoredPopover.ts';
import { THEME_OPTIONS, normalizeTheme, resolveTheme } from '../src/lib/theme.ts';
import {
  normalizeDefaultAssigned, settingsFromUiState, readCachedSettings, writeCachedSettings,
} from '../src/lib/settings.ts';
import {
  EMPTY_FILTERS, isFilterActive, activeFilterCount, countCards,
  cardMatchesFilters, filterCardsKeepingParentHeaders,
} from '../src/lib/boardFilter.ts';
import {
  ASSIGNED_VALUES, ASSIGNED_PANEL_OPTIONS, ASSIGNED_FILTER_OPTIONS, ASSIGNED_DEFAULT_OPTIONS,
} from '../src/lib/assigned.ts';
import { SWEDISH_VALUE_WORDS, englishValue } from '../src/lib/fieldValues.ts';
import { PRIORITY_STRIPE, VALUE_DOTS, priorityStripeClass, valueDotColor } from '../src/lib/valueColors.ts';
import { VALID_PRIORITIES, acceptedFieldValues, canonicalFieldValue } from './fields.ts';
import { parseItemLine, setItemDone } from './checklist-line.ts';
import { itemKeys } from './card-checklist.ts';
import { VALID_ASSIGNED, DONE_KEEP_CHOICES as SERVER_DONE_KEEP, DONE_ARCHIVE_LIMIT, normalizeDoneKeep as serverNormalizeDoneKeep } from './board-rules.ts';
import { PANEL_SIZE_KEY, readPanelLarge, savePanelLarge } from '../src/lib/panelSize.ts';
import { DONE_KEEP_CHOICES, DONE_KEEP_DEFAULT, normalizeDoneKeep } from '../src/lib/doneKeep.ts';

let failed = 0, passed = 0;
function eq(got, expected, label) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}

// ── A fake localStorage ──
function installStorage() {
  const m = new Map();
  globalThis.localStorage = {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: k => { m.delete(k); },
    key: i => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  } as any;
  return m;
}

// ── DRAFT_FIELDS ── The flat fields are a contract with drafts already in localStorage and
// with a tab that runs older code, which reads all of them and compares them with the card.
const FIELDS = ['title', 'description', 'priority', 'type', 'assigned', 'size', 'planned'];
eq(DRAFT_FIELDS, [...FIELDS, 'markdown'], 'DRAFT_FIELDS: the seven flat fields, and the whole text of a Markdown card');

const CARD = {
  title: 'T', description: '<b>d</b>', priority: 'high', type: 'bug',
  assigned: 'code', size: 'S', planned: '2026-11-11',
};

// ── readDraft / saveDraft / removeDraft ── What counts as changed is tested with cardEdits
// and draftEdits further down.
const store = installStorage();
eq(readDraft('a1'), null, 'readDraft: no draft → null');
eq(readDraft(''), null, 'readDraft: empty id → null');
eq(readDraft(undefined), null, 'readDraft: no id → null');

const before = Date.now();
saveDraft('a1', { ...CARD, extra: 'does not leak in' }, { title: { from: 'T', value: 'Mine' } });
const after = Date.now();
const d = readDraft('a1');
eq(FIELDS.map(f => d[f]), FIELDS.map(f => (f === 'title' ? 'Mine' : CARD[f])), 'saveDraft/readDraft: the card\'s fields with the change applied come back');
eq(Object.keys(d).sort(), [...FIELDS, 'from', 'savedAt'].sort(), 'saveDraft: only DRAFT_FIELDS, from and savedAt are written');
eq(typeof d.savedAt === 'number' && d.savedAt >= before && d.savedAt <= after, true, 'saveDraft: savedAt is a timestamp');
eq([...store.keys()], ['wahss-draft:a1'], 'saveDraft: the key is wahss-draft:<id>');

saveDraft('a2', { title: 'only title' }, { description: { from: '', value: 'text' } });
eq(FIELDS.map(f => readDraft('a2')[f]), ['only title', 'text', '', '', '', '', ''], 'saveDraft: fields missing on the card are written as ""');

saveDraft('', CARD, {});
saveDraft(undefined, CARD, {});
eq(store.size, 2, 'saveDraft: an empty id writes nothing');

removeDraft('a2');
eq([...store.keys()], ['wahss-draft:a1'], 'removeDraft: removes only that card\'s draft');
removeDraft('does-not-exist');
removeDraft('');
eq(store.size, 1, 'removeDraft: an unknown or empty id touches nothing');

store.set('wahss-draft:broken', '{not json');
eq(readDraft('broken'), null, 'readDraft: broken JSON → null, nothing thrown');
store.set('wahss-draft:number', '42');
eq(readDraft('number'), null, 'readDraft: JSON that is not an object → null');
store.set('wahss-draft:nothing', 'null');
eq(readDraft('nothing'), null, 'readDraft: JSON null → null');

// A draft from before the values became English has Swedish words. It is read as English:
// otherwise the panel shows an unknown value and offers a draft that is equal to the card.
{
  const card = { ...CARD, priority: 'low', assigned: 'human' };
  store.set('wahss-draft:sv', JSON.stringify({ ...card, priority: 'låg', assigned: 'människa', savedAt: 1 }));
  const sv = readDraft('sv');
  eq([sv?.priority, sv?.assigned], ['low', 'human'], 'readDraft: Swedish words in Value and Assigned become English');
  eq(draftEdits(sv, card), {}, 'readDraft: a draft where only the language differs is equal to the card (no banner)');
  eq(FIELDS.filter(f => f !== 'priority' && f !== 'assigned').map(f => sv?.[f]), ['T', '<b>d</b>', 'bug', 'S', '2026-11-11'], 'readDraft: the other fields are untouched');
  store.set('wahss-draft:sv', JSON.stringify({ ...card, title: 'låg', priority: 'Hög', savedAt: 1 }));
  eq([readDraft('sv')?.title, readDraft('sv')?.priority], ['låg', 'high'], 'readDraft: the title is text, and Hög is recognized in any case');
  // An unknown value stays as in the file, capitals too, because the server sends it so.
  const unknownCard = { ...CARD, priority: 'Hög (see below)', assigned: 'Robot' };
  store.set('wahss-draft:sv', JSON.stringify({ ...unknownCard, savedAt: 1 }));
  eq(draftEdits(readDraft('sv'), unknownCard), {}, 'readDraft: an unknown value is not changed (no false banner)');
  // A broken field must not cost the whole draft.
  store.set('wahss-draft:sv', JSON.stringify({ title: 'still here', priority: 5 }));
  eq([readDraft('sv')?.title, 'assigned' in (readDraft('sv') || {})], ['still here', false], 'readDraft: a value that is not text does not lose the draft, and a missing field is not added');
  // The starting value is translated like the value: a draft with `from` in Swedish is no
  // clash with a card that has only changed language.
  store.set('wahss-draft:sv', JSON.stringify({ ...card, priority: 'hög', savedAt: 1, from: { priority: 'låg' } }));
  const withFrom = draftEdits(readDraft('sv'), card);
  eq([withFrom, clashes(withFrom, card)], [{ priority: { from: 'low', value: 'high' } }, []], 'readDraft: the starting value in a draft is translated too, so the change of language is no clash');
}
store.clear();

store.set('wahss-draft:k', '{broken');
dropLanded('k', { title: { from: 'a', value: 'b' } }, CARD);
eq(store.get('wahss-draft:k'), '{broken', 'dropLanded: a broken draft is not touched');

// ── Storage that throws or is missing ── Private mode, blocked site data, full: no
// function may throw.
const throws = () => { throw new Error('SecurityError'); };
globalThis.localStorage = { getItem: throws, setItem: throws, removeItem: throws } as any;
let thrown = null;
try {
  saveDraft('a1', CARD, { title: { from: 'T', value: 'x' } });
  removeDraft('a1');
  dropLanded('a1', { title: { from: 'T', value: 'x' } }, CARD);
  persistDraft('a1', CARD, { offer: null, pending: {}, edits: { title: { from: 'T', value: 'x' } } });
  eq(readDraft('a1'), null, 'storage that throws: readDraft → null');
} catch (e) { thrown = e.message; }
eq(thrown, null, 'storage that throws: no function throws');

delete globalThis.localStorage;
thrown = null;
try {
  saveDraft('a1', CARD, { title: { from: 'T', value: 'x' } });
  removeDraft('a1');
  dropLanded('a1', { title: { from: 'T', value: 'x' } }, CARD);
  persistDraft('a1', CARD, { offer: null, pending: {}, edits: {} });
  eq(readDraft('a1'), null, 'no storage at all: readDraft → null');
} catch (e) { thrown = e.message; }
eq(thrown, null, 'no storage at all: no function throws');

// ── pendingSaves: holders of the lock, heartbeat, overlay ── The network is replaced
// through `io`, and the calls are counted. The heartbeat is made short.
const sleep = ms => new Promise<void>(r => setTimeout(r, ms));
// What must happen is waited for, and what must not happen gets a fixed time: on a busy machine
// a fixed time is too short for the first and only makes the second easier.
const LIMIT_MS = 10_000;
async function until(done: () => boolean) { for (const end = Date.now() + LIMIT_MS; !done() && Date.now() < end;) await sleep(2); }
function installIo() {
  const calls = { release: [], refresh: [] };
  let refreshStatus = 200;
  pendingSaves.__resetForTest();
  pendingSaves.__setIoForTest({
    heartbeatMs: 10,
    release: async (id) => { calls.release.push(id); return { status: 200 }; },
    refresh: async (id) => { calls.refresh.push(id); return { status: refreshStatus }; },
  });
  return { calls, setRefreshStatus: st => { refreshStatus = st; } };
}

// DELETE only when the LAST holder lets go. A reopened panel and a waiting save share a
// lockId, and closing the panel must not release the lock under the save.
{
  const { calls } = installIo();
  const panel = {}, save = {};
  pendingSaves.hold('L1', panel);
  pendingSaves.hold('L1', save, { beat: true });
  pendingSaves.drop('L1', panel);
  eq(calls.release, [], 'holders: the panel lets go but the save holds on → no DELETE');
  pendingSaves.drop('L1', panel);
  eq(calls.release, [], 'holders: a second drop by the same owner is harmless and releases nothing');
  pendingSaves.drop('L1', save);
  eq(calls.release, ['L1'], 'holders: the last holder lets go → exactly one DELETE');
  pendingSaves.drop('L1', save);
  eq(calls.release, ['L1'], 'holders: a drop after DELETE gives no second DELETE');
}

// The heartbeat: only while a save (beat) holds the lock, and the lock is never taken again
// after a 404, since a new lockId would stop the queued PATCH.
{
  const { calls, setRefreshStatus } = installIo();
  const panel = {}, save = {};
  pendingSaves.hold('L2', panel); // only the panel, which has its own heartbeat
  await sleep(60);
  eq(calls.refresh.length, 0, 'heartbeat: a panel as holder (without beat) gives no refresh from the store');
  pendingSaves.hold('L2', save, { beat: true });
  await until(() => calls.refresh.length >= 2);
  truthy(calls.refresh.length >= 2 && calls.refresh.every(id => id === 'L2'), 'heartbeat: a save as holder keeps the lock alive');
  pendingSaves.drop('L2', save);
  const afterDrop = calls.refresh.length;
  await sleep(60);
  eq(calls.refresh.length, afterDrop, 'heartbeat: stops when the last holder with beat has let go');
  pendingSaves.drop('L2', panel);

  const save2 = {};
  pendingSaves.hold('L3', save2, { beat: true });
  setRefreshStatus(404);
  await until(() => calls.refresh.includes('L3'));
  const at404 = calls.refresh.length;
  await sleep(60);
  eq([calls.refresh.includes('L3'), calls.refresh.length], [true, at404], 'heartbeat: 404 stops the loop, the lock is not taken again and not refreshed');
  eq(calls.release.includes('L3'), false, 'heartbeat: 404 does not release the lock by itself');
  pendingSaves.drop('L3', save2);
}
function truthy(v, label) { eq(Boolean(v), true, label); }

// An answer about a lock can carry the very lock that is being released (a tab gets the
// same lock each time it asks). DELETE waits for the answer, and is not sent if somebody
// took the lock in the meantime.
{
  const { calls } = installIo();
  const old = {}, next = {};
  let respond: (v?: unknown) => void = () => {};
  const response = new Promise(r => { respond = r; });
  pendingSaves.lockAsked(response);
  void response.then(() => pendingSaves.hold('L9', next));
  pendingSaves.hold('L9', old);
  pendingSaves.drop('L9', old);
  eq(calls.release, [], 'lock answer on its way: the release waits for it');
  respond();
  await sleep(5);
  eq(calls.release, [], 'lock answer on its way: the new panel got the same lock, and it is not released');
  pendingSaves.drop('L9', next);
  eq(calls.release, ['L9'], 'lock answer on its way: when it lets go nothing is on its way, so DELETE at once');
  let reject: (e: unknown) => void = () => {};
  pendingSaves.lockAsked(new Promise((_, no) => { reject = no; }));
  pendingSaves.hold('L10', old); pendingSaves.drop('L10', old);
  reject(new Error('the network'));
  await sleep(5);
  eq(calls.release, ['L9', 'L10'], 'lock answer on its way: without a new holder the lock is released when the answer has come');
}

// begin/settle: the save holds the card's lock until it is settled.
{
  const { calls } = installIo();
  const t = pendingSaves.begin('P', 'k1', { updates: { title: 'New' }, lockId: 'L4' });
  eq(pendingSaves.hasPending('P', 'k1'), true, 'begin: the card has a waiting save');
  eq(pendingSaves.hasPending('P', 'k2'), false, 'begin: another card has none');
  eq(pendingSaves.hasPending('Q', 'k1'), false, 'begin: another project has none');
  eq(calls.release, [], 'begin: the lock is held');
  const settled = [];
  const off = pendingSaves.onSettled(ev => settled.push(ev));
  pendingSaves.settle(t, true, { id: 'k1', title: 'New' });
  off();
  eq(pendingSaves.hasPending('P', 'k1'), false, 'settle(ok): no longer waiting');
  eq(calls.release, ['L4'], 'settle(ok): the lock is released when the save was the last holder');
  eq(settled, [{ project: 'P', cardId: 'k1', updates: { title: 'New' }, card: { id: 'k1', title: 'New' } }],
    'settle(ok): the listeners get the landed card and the sent fields');
}

// A failed save: the overlay lets go of the values, and the card is marked until it is
// opened.
{
  installIo();
  const t = pendingSaves.begin('P', 'k1', { updates: { title: 'New' }, lockId: null });
  const cols = [{ id: 'backlog', cards: [{ id: 'k1', title: 'Old' }] }];
  eq(pendingSaves.overlay(cols, 'P')[0].cards[0].title, 'New', 'overlay: a waiting save gives the new values');
  pendingSaves.settle(t, false);
  eq(pendingSaves.overlay(cols, 'P'), cols, 'overlay: a failed save is not applied');
  eq([...pendingSaves.failedIds('P')], ['k1'], 'settle(fail): the card is marked "not saved"');
  eq([...pendingSaves.pendingIds('P')], [], 'settle(fail): no longer waiting');
  pendingSaves.clearFailed('P', 'k1');
  eq([...pendingSaves.failedIds('P')], [], 'clearFailed: the mark goes away');
}

// overlay: only ids that exist, nothing comes back, merged in the order they began.
{
  installIo();
  const cols = [
    { id: 'backlog', cards: [{ id: 'a', title: 'A', priority: 'high' }, { id: 'b', title: 'B' }] },
    { id: 'done', cards: [] },
  ];
  eq(pendingSaves.overlay(cols, 'P'), cols, 'overlay: nothing waits → the same array (nothing allocated)');
  pendingSaves.begin('P', 'a', { updates: { title: 'A1', priority: null, description: 'd1' } });
  pendingSaves.begin('P', 'a', { updates: { title: 'A2' } });
  const out = pendingSaves.overlay(cols, 'P');
  eq(out[0].cards[0], { id: 'a', title: 'A2', priority: '', description: 'd1' },
    'overlay: two waiting on the same card are merged, the later wins, null becomes empty');
  eq(out[0].cards[1], cols[0].cards[1], 'overlay: an untouched card is the same object');
  eq(out[1], cols[1], 'overlay: an untouched column is the same object');
  eq(cols[0].cards[0].title, 'A', 'overlay: the input is not mutated');
  eq(pendingSaves.overlay(cols, 'Q'), cols, 'overlay: the saves of another project are not applied');
  const withoutA = [{ id: 'backlog', cards: [{ id: 'b', title: 'B' }] }];
  const ut2 = pendingSaves.overlay(withoutA, 'P');
  eq(ut2[0].cards.map(c => c.id), ['b'], 'overlay: a card archived while it waited does not come back');
  eq(ut2, withoutA, 'overlay: … and nothing changed at all');
  eq(pendingSaves.overlayCard({ id: 'a', title: 'A', priority: 'hög' }, 'P'), { id: 'a', title: 'A2', priority: '', description: 'd1' }, 'overlayCard: one card gets the same values as overlay gives it');
  const unchanged = { id: 'b', title: 'B' };
  eq([pendingSaves.overlayCard(unchanged, 'P') === unchanged, pendingSaves.overlayCard(null, 'P')], [true, null], 'overlayCard: a card without a waiting save is the same object, and no card is no card');
  const ut3 = pendingSaves.overlay([{ id: 'x', cards: [{ id: 'a', title: 'A', mtime: 1 }] }], 'P');
  eq(Object.keys(ut3[0].cards[0]).sort(), ['description', 'id', 'mtime', 'priority', 'title'],
    'overlay: only the draft fields are touched, no other field on the card');
}
pendingSaves.__resetForTest();

// ── api.ts: retry after 409 (onConflict) ── A fake server with a pause and an mtime. A git
// hook rewrites the file during the pause (new mtime, same content), so saves that waited
// carry an mtime from before it and get 409 when the pause ends. The hook decides whether
// the write is safe to send again (cardSave.ts compares the card's fields, here it only
// answers).
async function withPausedServer(fn) {
  const orig = globalThis.fetch;
  const server = { paused: true, mtime: 100, log: [] };
  const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (url, o) => {
    const body = o.body ? JSON.parse(o.body) : {};
    if (server.paused) return answer(423, { error: 'paused', pause: { project: 'P', expiresAt: Date.now() + 60000 } });
    // As the server: a write without an mtime always goes through.
    if (body.mtime !== undefined && body.mtime !== server.mtime) { server.log.push(409); return answer(409, { error: 'somebody else has changed the file', diskMtime: server.mtime }); }
    server.mtime += 10;
    server.log.push(200);
    return answer(200, { card: { id: String(url).split('/').pop(), title: body.title }, mtime: server.mtime });
  };
  __setPauseTimingForTest({ pollMs: 5, capMs: 60000 });
  try { await fn(server); } finally { globalThis.fetch = orig; }
}
const slept = ms => new Promise<void>(r => setTimeout(r, ms));

// Two saves in the same pause and a rewritten file: each gets its own 409 and its own
// retry. The second does NOT borrow the new mtime of the first: it came from a retry and
// covers what somebody else has written, which the second save has not been compared with.
await withPausedServer(async (server) => {
  let hookCalls = 0;
  const hook = async () => { hookCalls++; return server.mtime; };
  const a = patchCard('P', 'A', { title: 'a', mtime: 100 }, null, false, hook);
  const b = patchCard('P', 'B', { title: 'b', mtime: 100 }, null, false, hook);
  await slept(40);                     // both have met the pause or are queued
  server.mtime = 150;                // new mtime, same content
  server.paused = false;
  const [ra, rb] = await Promise.allSettled([a, b]);
  eq([ra.status, rb.status], ['fulfilled', 'fulfilled'], 'retry: both saves in the same pause land after the file was rewritten');
  eq(server.log, [409, 200, 409, 200], 'retry: the queued one does not borrow the mtime after a retry, it gets its own 409 and its own retry');
  eq(hookCalls, 2, 'retry: the hook is called for each, every save compares itself');
});

// The hook says no (somebody else changed the card): the caller gets the 409, nothing is
// sent again, and the next write in the queue is tried on its own.
await withPausedServer(async (server) => {
  const reject = async () => null;
  const a = patchCard('P', 'A', { title: 'a', mtime: 100 }, null, false, reject);
  await slept(30);
  server.mtime = 150;
  server.paused = false;
  let error = null;
  try { await a; } catch (e) { error = e; }
  eq(error && error.status, 409, 'retry: the hook says no → the 409 goes to the caller');
  eq(server.log, [409], 'retry: the hook says no → no second PATCH is sent');
});

// The same without a pause: the mtime covers the whole file, and an agent may have written
// on another card. The hook decides, there is one retry, and a no is a conflict.
await withPausedServer(async (server) => {
  server.paused = false;
  let calls = 0;
  const r = await patchCard('P', 'A', { title: 'a', mtime: 1 }, null, false, async () => { calls++; return server.mtime; });
  eq([r.card.title, calls, server.log], ['a', 1, [409, 200]], 'retry: a 409 without a pause is retried once when the hook says yes');
});
await withPausedServer(async (server) => {
  server.paused = false;
  let error = null;
  try { await patchCard('P', 'A', { title: 'a', mtime: 1 }, null, false, async () => null); } catch (e) { error = e; }
  eq([error && error.status, server.log], [409, [409]], 'retry: without a pause, the hook says no → the 409 goes on and nothing is sent again');
});
// Writes to columns only retry a 409 after a write pause (`onPauseConflict`). Without a
// pause the 409 goes on and the hook is not even called.
await withPausedServer(async (server) => {
  server.paused = false;
  let calls = 0;
  let error = null;
  try { await renameColumn('P', 'custom', { name: 'New', mtime: 1 }, { onPauseConflict: async () => { calls++; return server.mtime; } }); } catch (e) { error = e; }
  eq([error && error.status, calls, server.log], [409, 0, [409]], 'column: a 409 without a pause is not retried and the hook is not called');
  error = null;
  try { await createColumn('P', { name: 'New', mtime: 1 }, { onPauseConflict: async () => { calls++; return server.mtime; } }); } catch (e) { error = e; }
  eq([error && error.status, calls, server.log], [409, 0, [409, 409]], 'column: the same for a new column');
});
await withPausedServer(async (server) => {
  let calls = 0;
  const a = renameColumn('P', 'custom', { name: 'New', mtime: 100 }, { onPauseConflict: async () => { calls++; return server.mtime; } });
  await slept(30);
  server.mtime = 150;
  server.paused = false;
  const r = await a.then(() => 'ok', e => e.status);
  eq([r, calls, server.log], ['ok', 1, [409, 200]], 'column: a 409 after a write pause is retried once');
});
// If the file changes again between the hook's reading and the retry it is over: one retry
// per write.
await withPausedServer(async (server) => {
  server.paused = false;
  let calls = 0;
  let error = null;
  try { await patchCard('P', 'A', { title: 'a', mtime: 1 }, null, false, async () => { calls++; const m = server.mtime; server.mtime += 5; return m; }); } catch (e) { error = e; }
  eq([error && error.status, calls, server.log], [409, 1, [409, 409]], 'retry: a second 409 goes on, never more than one retry');
});

// The hook throws (the reading failed): the caller gets the 409 of the save, not the hook's
// error.
await withPausedServer(async (server) => {
  server.paused = false;
  let error = null;
  try { await patchCard('P', 'A', { title: 'a', mtime: 1 }, null, false, async () => { throw new Error('the network'); }); } catch (e) { error = e; }
  eq([error && error.status, server.log], [409, [409]], 'retry: a hook that throws gives the 409 of the save');
});

// The card's lock (cardLock.ts): the wait for the answer has a limit, the body of the
// answer included, and an answer that comes later is still taken care of.
{
  const orig = globalThis.fetch;
  // Never answers, but obeys the signal like a real fetch.
  const never = (o: any) => new Promise<any>((_, reject) => { o?.signal?.addEventListener('abort', () => reject(o.signal.reason)); });
  const JSONH = { 'Content-Type': 'application/json' };
  // AbortSignal.timeout does not keep Node alive, but this does.
  const awake = setInterval(() => {}, 50);
  const within = <T>(p: Promise<T>) => Promise.race([p, new Promise<string>(r => { setTimeout(() => r('hangs'), LIMIT_MS).unref(); })]);
  try {
    __setLockTimingForTest({ waitMs: 40, abortMs: 300 });
    const ask = { project: 'P', cardId: 'A', locker: 'ui-1', reason: 'r' };
    installIo();
    globalThis.fetch = ((_u: any, o: any) => never(o)) as any;
    const f1 = askForLock(ask);
    eq([await within(f1.wait), (await f1.answer).lockId], [null, null], 'lock answer: the wait has a limit, and the request is given up in the end');
    globalThis.fetch = (async (_u: any, o: any) => new Response(new ReadableStream({ start(ctl) { o.signal.addEventListener('abort', () => ctl.error(o.signal.reason)); } }), { headers: JSONH })) as any;
    eq(await within(askForLock(ask).wait), null, 'lock answer: the limit covers the body of the answer too');
    let respond = () => {};
    globalThis.fetch = (() => new Promise(r => { respond = () => r(new Response('{"lock":{"lockId":"L"}}', { headers: JSONH })); })) as any;
    // A release waits for the answer, but never longer than the limit.
    const { calls } = installIo();
    const f3 = askForLock(ask);
    pendingSaves.hold('other', calls); pendingSaves.drop('other', calls);
    const atOnce = [...calls.release];
    await until(() => calls.release.length > 0);
    eq([atOnce, calls.release], [[], ['other']], 'lock answer: a release waits for it, but at most until the limit');
    const waited = await f3.wait;
    respond();
    eq([waited, (await f3.answer).lockId], [null, 'L'], 'lock answer: if it comes after the limit the lock is still taken care of');
    globalThis.fetch = (async () => new Response('{"conflict":{"locker":"cli"}}', { status: 423, headers: JSONH })) as any;
    eq(await askForLock(ask).answer, { lockId: null, blocked: true, conflict: { locker: 'cli' } }, 'lock answer: somebody else holds the card');
    globalThis.fetch = (async () => { throw new Error('the network'); }) as any;
    eq(await askForLock(ask).wait, null, 'lock answer: a network error gives no lock and throws nothing');
  } finally {
    clearInterval(awake);
    globalThis.fetch = orig;
    __setLockTimingForTest({ waitMs: 4000, abortMs: 30_000 });
    pendingSaves.__resetForTest();
  }
}

// A write that went without a lock and was refused asks for the lock again, once.
{
  const refused = (extra = {}) => Object.assign(new Error('the card is locked'), { status: 423, body: extra });
  const attempt = async (lock: any, relock: any, answer: any[]) => {
    const carried: (string | null)[] = [];
    let requests = 0;
    const out = await writeWithLock(lock, relock && (() => { requests++; return relock(); }), async id => { carried.push(id); const s = answer.shift(); if (s instanceof Error) throw s; return s; }).then(x => x, e => e.message);
    return [out, carried, requests];
  };
  eq(await attempt(Promise.resolve(null), async () => 'L', [refused(), 'ok']), ['ok', [null, 'L'], 1], 'refused without a lock: the lock is asked for again and the write is sent again with it');
  eq(await attempt(null, async () => 'L', [refused(), 'ok']), ['ok', [null, 'L'], 1], 'refused without a lock: also when no answer was awaited');
  eq(await attempt(null, async () => null, [refused()]), ['the card is locked', [null], 1], 'refused without a lock: if somebody else holds the card the error goes on');
  eq(await attempt(null, async () => 'L', [refused(), refused()]), ['the card is locked', [null, 'L'], 1], 'refused without a lock: only one retry');
  eq(await attempt('L0', async () => 'L', [refused()]), ['the card is locked', ['L0'], 0], 'refused WITH a lock: somebody else holds the card, no retry');
  eq(await attempt(null, async () => 'L', [refused({ pause: {} })]), ['the card is locked', [null], 0], 'refused by a pause: nothing to do with the lock');
  eq(await attempt(null, async () => 'L', [Object.assign(new Error('x'), { status: 500 })]), ['x', [null], 0], 'another error: no retry');
  eq(await attempt(null, undefined, [refused()]), ['the card is locked', [null], 0], 'without a way to get a new lock the error goes on');
}

// Without a hook a 409 goes straight on, with or without a pause.
await withPausedServer(async (server) => {
  server.paused = false;
  let error = null;
  try { await patchCard('P', 'A', { title: 'a', mtime: 1 }); } catch (e) { error = e; }
  eq([error && error.status, server.log], [409, [409]], 'retry: without a hook a 409 is a conflict');
});

// A drop sends the order of all cards, so it never borrows: it is placed on a fresh reading
// (dropAgain.ts) and sent once more with that mtime. Also behind a write of the user's own
// that nobody has come between, since a move from the panel or a new card is not in its order.
for (const mtime of [100, 150]) await withPausedServer(async (server) => {
  const a = patchCard('P', 'A', { column: 'doing', mtime: 100 }, null, false, async () => server.mtime);
  const sent: any[] = [];
  const through = globalThis.fetch;
  globalThis.fetch = (url, o) => { if (String(url).includes('/board/') && !server.paused) sent.push(JSON.parse(o!.body as string)); return through(url, o); };
  const drop = saveBoard('P', { mtime: 100, columns: ['old'], skipAutoArchive: true }, async () => ({ mtime: server.mtime, body: { columns: ['fresh'] } }));
  await slept(40);
  server.mtime = mtime;
  server.paused = false;
  const [ra, rd] = await Promise.allSettled([a, drop]);
  eq([ra.status, rd.status], ['fulfilled', 'fulfilled'], `drop: lands behind the user's own write (${mtime})`);
  eq(sent, [{ mtime: 100, columns: ['old'], skipAutoArchive: true }, { mtime: mtime + 10, columns: ['fresh'], skipAutoArchive: true }], `drop: the old order never goes out with a newer mtime (${mtime})`);
});
// The same for a batch: a section over loose cards, worked out on the board as it was shown.
await withPausedServer(async (server) => {
  const a = patchCard('P', 'A', { column: 'doing', mtime: 100 }, null, false, async () => server.mtime);
  const sent: any[] = [];
  const through = globalThis.fetch;
  globalThis.fetch = (url, o) => { if (String(url).includes('/apply/') && !server.paused) sent.push(JSON.parse(o!.body as string)); return through(url, o); };
  const batch = api.applyOps('P', { ops: [{ op: 'old' }], mtime: 100 }, { onConflict: async () => ({ mtime: server.mtime, body: { ops: [{ op: 'fresh' }] } }) });
  await slept(40);
  server.paused = false;
  eq((await Promise.allSettled([a, batch])).map(r => r.status), ['fulfilled', 'fulfilled'], 'batch: lands behind a write of the user\'s own');
  eq(sent, [{ ops: [{ op: 'old' }], mtime: 100 }, { ops: [{ op: 'fresh' }], mtime: 110 }], 'batch: the old operations never go out with a newer mtime');
});
// One more try and not two, and none when the place is gone.
for (const [again, log] of [[true, [409, 409]], [false, [409]]] as const) await withPausedServer(async (server) => {
  server.paused = false;
  let asked = 0;
  const [r] = await Promise.allSettled([saveBoard('P', { mtime: 1, columns: [] }, async () => { asked++; const { mtime } = server; server.mtime += 50; return again ? { mtime, body: { columns: [] } } : null; })]);
  eq([r.status, (r as any).reason?.body?.diskMtime !== undefined, asked, server.log], ['rejected', true, 1, log], `drop: the user gets the conflict (${again ? 'the file changed again' : 'the place is gone'})`);
});

// A card write behind a save that landed WITHOUT a retry borrows: nobody else can have
// written between the reading of the board and our own write.
await withPausedServer(async (server) => {
  let calls = 0;
  const hook = async () => { calls++; return server.mtime; };
  const a = patchCard('P', 'A', { title: 'a', mtime: 100 }, null, false, hook);
  const b = patchCard('P', 'B', { title: 'b', mtime: 100 }, null, false, hook);
  await slept(40);
  server.paused = false;
  await Promise.allSettled([a, b]);
  eq([server.log, calls], [[200, 200], 0], 'retry: if the file was not rewritten the queued one borrows the mtime and there is no 409');
});

// Which writes may a card write borrow from? EVERY write in api.ts is tried as the one
// ahead in the queue, and the list is compared with what the module exports, so a new write
// without a row here fails. Between the reading of the board (mtime 100) and the end of the
// pause an agent has written (mtime 150). The write ahead goes through, either without an
// mtime or with a newer one than the card write has, and its answer then covers the agent's
// change. The card write must get its own 409, otherwise the agent's text is written over
// with 200.
{
  const NO_MTIME = undefined as any;
  const AHEAD: Record<string, (m: number) => Promise<any>> = {
    saveBoard: m => saveBoard('P', { mtime: m, columns: [] }),
    patchCard: m => patchCard('P', 'A', { title: 'a', mtime: m }),
    createCard: m => api.createCard('P', { title: 'a', mtime: m }),
    archiveCard: () => archiveCard('P', 'A'),
    deleteCard: () => deleteCard('P', 'A'),
    createHeader: m => api.createHeader('P', { title: 'a', mtime: m }),
    createColumn: m => api.createColumn('P', { columnId: 'later', mtime: m }),
    deleteColumn: () => api.deleteColumn('P', 'later'),
    renameColumn: m => renameColumn('P', 'later', { name: 'New', mtime: m }),
    repairIds: m => api.repairIds('P', m),
    applyOps: m => api.applyOps('P', { ops: [], mtime: m }),
  };
  const NOT_QUEUED = ['listProjects', 'getTeam', 'changeTeam', 'getBoard', 'getArchive', 'getRepair', 'restartServer', 'subscribePauseWait', 'isWaitingForPause', '__setPauseTimingForTest', '__pauseTimingForTest', '__resetQueuesForTest'];
  eq(Object.keys(api).sort(), [...Object.keys(AHEAD), ...NOT_QUEUED].sort(), 'borrowing: every write in api.ts has a row here');
  // The same call with other bodies: an item and a comment carry no mtime, so the server
  // never compares them with the file.
  const WITHOUT_MTIME: typeof AHEAD = {
    'patchCard with an item': () => patchCard('P', 'A', { itemKey: 'k', itemDone: true }),
    'patchCard with a new item': () => patchCard('P', 'A', { item: 'new' }),
    'patchCard with a comment': () => patchCard('P', 'A', { comment: 'new' }),
    'patchCard that removes a comment': () => patchCard('P', 'A', { deleteComment: 'c' }),
  };
  for (const [name, write] of Object.entries({ ...AHEAD, ...WITHOUT_MTIME })) {
    for (const [what, m] of [['without mtime', NO_MTIME], ['with a fresh mtime', 150]] as const) {
      await withPausedServer(async (server) => {
        const a = write(m);
        const comparedWith: number[] = [];
        const b = patchCard('P', 'B', { title: 'b', mtime: 100 }, null, false, async () => { comparedWith.push(server.mtime); return null; });
        await slept(20);
        server.mtime = 150;                // the agent writes during the pause
        server.paused = false;
        const [ra, rb] = await Promise.allSettled([a, b]);
        eq([ra.status, rb.status, server.log, comparedWith], ['fulfilled', 'rejected', [200, 409], [160]], `borrowing: a card write behind ${name} ${what} does not borrow and gets its own 409`);
      });
    }
    // Without an agent, and with the same reading as the card write: it still borrows.
    if (['archiveCard', 'deleteCard', 'deleteColumn'].includes(name) || name in WITHOUT_MTIME) continue;
    await withPausedServer(async (server) => {
      const a = write(100);
      const b = patchCard('P', 'B', { title: 'b', mtime: 100 });
      await slept(20);
      server.paused = false;
      await Promise.allSettled([a, b]);
      eq(server.log, [200, 200], `borrowing: behind ${name} from the same reading the card write borrows`);
    });
  }
  // The repair writes what the dry run showed, so it follows the same rule as a card write.
  // What creates something new always borrows.
  for (const [name, lands] of [['repairIds', false], ['createCard', true], ['createHeader', true], ['createColumn', true], ['saveBoard', false]] as const) {
    await withPausedServer(async (server) => {
      const a = archiveCard('P', 'A');
      const b = AHEAD[name](100);
      await slept(20);
      server.paused = false;
      await Promise.allSettled([a, b]);
      eq(server.log, [200, lands ? 200 : 409], `borrowing: ${name} behind an archiving ${lands ? 'borrows and lands' : 'gets its own 409'}`);
    });
  }
  // The names are no project's, also when an id is the same word as a project that is being committed.
  {
    const held = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (url: string, o?: RequestInit) => {
      if (!o?.method) return new Response('{}');
      sent.push(`${o.method} ${url}`);
      return url.includes('/cards/') ? new Response(JSON.stringify({ pause: {} }), { status: 423 }) : new Response('{"team":[]}');
    }) as typeof fetch;
    const card = archiveCard('codex', 'A').catch(() => null);
    const team = await Promise.race([api.changeTeam({ action: 'delete', member: { ...NO_NAMES.get('code')!, id: 'codex' } }), slept(500).then(() => 'held')]);
    eq([team, sent.includes('DELETE api/team/codex')], [{ team: [] }, true], 'changeTeam: does not wait for the project with the same name as the id');
    const bodies: unknown[] = [];
    globalThis.fetch = (async (_url: string, o?: RequestInit) => { bodies.push(o?.body ?? null); return new Response('{}'); }) as typeof fetch;
    for (const giveTo of ['kim', undefined]) await api.changeTeam({ action: 'delete', member: NO_NAMES.get('code')!, giveTo });
    eq(bodies.map(b => b && JSON.parse(String(b))), [{ giveTo: 'kim' }, null], 'changeTeam: who gets the cards is sent, and nothing when nobody does');
    await card;
    globalThis.fetch = held;
  }
  // The chain: borrowing goes on through several writes of our own and is broken by one
  // without an mtime.
  await withPausedServer(async (server) => {
    const all = [saveBoard('P', { mtime: 100 }), patchCard('P', 'A', { mtime: 100 }), patchCard('P', 'B', { mtime: 100 }), archiveCard('P', 'C'), saveBoard('P', { mtime: 100 }), patchCard('P', 'D', { mtime: 100 })];
    await slept(20);
    server.paused = false;
    const out = await Promise.allSettled(all);
    eq([server.log, out.map(u => u.status === 'fulfilled')], [[200, 200, 200, 200, 409, 409], [true, true, true, true, false, false]], 'borrowing: the chain holds through three writes and is broken by the archiving');
  });
}
__setPauseTimingForTest({ pollMs: 2000, capMs: 31 * 60 * 1000 });

// A reading that answers late puts back an older board while a save is on its way. The save's
// mtime covers the file, not those columns: a drop would send their old order with it and get
// 200.
for (const [what, during, mtime, readings] of [['the same', 100, 200, 0], ['an older', 50, 50, 1], ['a newer', 150, 200, 0]] as const) {
  const of = (m: number) => ({ mtime: m, columns: [{ id: 'a', cards: [{ id: 'A', title: 'a' }] }] });
  let board: any = of(100), land: (v: any) => void = () => {}, read = 0;
  const save = createCardSaver({
    project: 'P', board: () => board, setBoard: f => { board = f(board); },
    getBoard: () => { read++; return new Promise(() => {}); },
    patchCard: () => new Promise(r => { land = r; }),
  });
  const saved = save('A', { title: { from: 'a', value: 'b' } });
  await slept(0);
  board = of(during);
  land({ card: { id: 'A', title: 'b' }, mtime: 200 });
  await saved;
  eq([board.mtime, board.columns[0].cards[0].title, read], [mtime, 'b', readings], `landed save: on ${what} board`);
}

// ── pendingSaves: a save that fails tells the open panels ──
{
  installIo();
  const events = [];
  const off = pendingSaves.onFailed(ev => events.push(ev));
  const t = pendingSaves.begin('P', 'k1', { updates: { title: 'New' }, lockId: null });
  const e = Object.assign(new Error('somebody else has changed the file'), { status: 409 });
  pendingSaves.settle(t, false, null, e);
  off();
  eq(events, [{ project: 'P', cardId: 'k1', updates: { title: 'New' }, status: 409, message: 'somebody else has changed the file' }],
    'onFailed: a failed save gives an event with status and message');
  const t2 = pendingSaves.begin('P', 'k2', { updates: { title: 'X' }, lockId: null });
  const others = [];
  const off2 = pendingSaves.onFailed(ev => others.push(ev));
  pendingSaves.settle(t2, true, { id: 'k2' });
  off2();
  eq(others, [], 'onFailed: a save that worked gives no event');
}
pendingSaves.__resetForTest();

// ── queueBanner: only failed and unknown entries, closed per device ──
{
  installStorage();
  const post = (id, status, extra = {}) => ({
    queueId: id, status, writer: 'chat', finishedAt: 1, ops: [{ op: 'add', title: 'New' }],
    error: { error: 'x' }, ...extra,
  });
  const queue = { queued: 2, failed: [post('a', 'failed'), post('b', 'unknown'), post('c', 'written'), { status: 'failed' }] };
  eq(visibleFailures(queue, new Set()).map(e => e.queueId), ['a', 'b'],
    'visibleFailures: failed and unknown are shown; written and an entry without queueId are not');
  eq(visibleFailures({ queued: 3, failed: [] }, new Set()), [], 'visibleFailures: queued entries that wait give no banner');
  eq(visibleFailures(undefined, new Set()), [], 'visibleFailures: an older server without the queue field gives no banner');
  eq(visibleFailures(queue, new Set(['a'])).map(e => e.queueId), ['b'], 'visibleFailures: a closed entry is not shown');

  // The closing survives a reload and only applies to the closed entry.
  const after = dismissIds(readDismissed(), ['a']);
  eq([...after], ['a'], 'dismissIds: returns the new set');
  eq([...readDismissed()], ['a'], 'dismissIds: the closing stays in localStorage (reload)');
  eq(visibleFailures(queue, readDismissed()).map(e => e.queueId), ['b'], 'dismissIds: after a reload only the one that was not closed is shown');
  eq([...dismissIds(readDismissed(), ['b', 'c'])].sort(), ['a', 'b', 'c'], 'dismissIds: adds, never removes');

  // The limit: the oldest fall out.
  localStorage.removeItem('wahss-queue-dismissed');
  dismissIds(new Set(), Array.from({ length: 250 }, (_, i) => `id${i}`));
  const left = readDismissed();
  eq([left.size, left.has('id249'), left.has('id49'), left.has('id50')], [200, true, false, true],
    'dismissIds: at most 200 ids are stored, the oldest fall out');

  // Broken or unavailable storage: nothing thrown, and the closing still applies in the
  // state.
  localStorage.setItem('wahss-queue-dismissed', '{broken');
  eq([...readDismissed()], [], 'readDismissed: broken JSON gives an empty set');
  localStorage.setItem('wahss-queue-dismissed', '{"a":1}');
  eq([...readDismissed()], [], 'readDismissed: the wrong form gives an empty set');
  const owned = globalThis.localStorage;
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } } as any;
  eq([...readDismissed()], [], 'readDismissed: storage that throws gives an empty set');
  eq([...dismissIds(new Set(['x']), ['y'])].sort(), ['x', 'y'], 'dismissIds: storage that throws, the set is still updated');
  globalThis.localStorage = owned;

  eq([writerLabel('chat'), writerLabel('code'), writerLabel('cowork'), writerLabel('me')], ['Chat', 'Code', 'Cowork', 'En agent'],
    'writerLabel: chat → Chat, cli (code) → Code');
  eq([writerLabel('terminal'), writerLabel('terminal', readTeam([{ id: 'terminal', kind: 'agent', name: 'Skalet' }]))], ['Terminal', 'Skalet'], 'writerLabel: a person in the terminal is not an agent');

  const titleOf = id => ({ k1: 'Old card' }[id] || null);
  eq(describeOps([{ op: 'add', title: 'New' }, { op: 'edit', id: 'k1' }, { op: 'archive', id: 'abcdef123456' }], titleOf),
    'Lägg till ”New” · Ändra ”Old card” · Arkivera ”abcdef12”',
    'describeOps: the title of an add, the card\'s title from the board, otherwise the start of the id');
  eq(describeOps(Array.from({ length: 5 }, () => ({ op: 'delete', id: 'k1' })), titleOf).endsWith('+2 till'), true,
    'describeOps: at most three operations are shown, the rest are counted');
  eq(describeOps(undefined), '', 'describeOps: no operations give an empty string');

  const pe = failureReason({ status: 'failed', error: { reason: 'pause-expired', error: 'the server\'s text' } });
  eq([/Pausen gick ut innan commiten blev klar/.test(pe), /gjordes inte/.test(pe)], [true, true], 'failureReason: pause-expired → the pause ran out, the write was not made');
  eq(/Servern startades om medan skrivningen låg i kön/.test(failureReason({ status: 'failed', error: { reason: 'restart' } })), true,
    'failureReason: failed + restart → the server was restarted');
  const uk = failureReason({ status: 'unknown', error: { reason: 'restart' } });
  eq([/kan ha landat/.test(uk), /Kontrollera kortet/.test(uk)], [true, true], 'failureReason: unknown → may have landed, check the card');
  eq(/kan ha landat/.test(failureReason({ status: 'unknown', error: { error: 'unexpected' } })), true,
    'failureReason: unknown without a reason → may have landed');
  eq(failureReason({ status: 'failed', error: { status: 423, error: 'the card is locked' } }), 'Skrivningen gjordes inte: the card is locked',
    'failureReason: a server error is shown word for word');
  eq(failureReason({ status: 'failed' }), 'Skrivningen gjordes inte.', 'failureReason: without an error a short sentence');
}

// ── mergeWriteResponse ──
{
  const prev = { mtime: 1, queue: { queued: 1, failed: [] }, server: { stale: false }, repair: { idIssues: 0 } };
  eq(mergeWriteResponse(prev, { mtime: 2, columns: [] }).queue, prev.queue, 'mergeWriteResponse: queue is kept when the write answer does not have it');
  eq(mergeWriteResponse(prev, { mtime: 2, queue: { queued: 0, failed: [] } }).queue, { queued: 0, failed: [] },
    'mergeWriteResponse: an answer with its own queue wins');
  eq(mergeWriteResponse(null, { mtime: 2 }).queue, undefined, 'mergeWriteResponse: without prev and without queue, queue is undefined');
  // The answer to a write does not have the list of people and agents.
  const withTeam = { mtime: 1, team: [{ id: 'code', kind: 'agent', name: 'Robo' }] };
  eq(mergeWriteResponse(withTeam, { mtime: 2, columns: [] }).team, withTeam.team, 'mergeWriteResponse: team is kept when the write answer does not have it');
  // A poll updates what is not in PLAN.md, and leaves the cards and the mtime alone.
  const polled = mergePoll({ ...withTeam, columns: ['old'], queue: 1 }, { mtime: 2, columns: ['new'], queue: 2, server: 3, team: [] });
  eq([polled.mtime, polled.columns, polled.queue, polled.server, polled.team], [1, ['old'], 2, 3, []], 'mergePoll: the names and the banners are new, the cards are not');
  const copy = structuredClone(withTeam);
  eq(mergePoll(withTeam, copy).team === withTeam.team, true, 'mergePoll: the same names are the same object, so no card is drawn again');
  eq(mergePoll(withTeam, { mtime: 2, team: [] }, { ownNames: true }).team, withTeam.team, 'mergePoll: an answer that was on its way when a name was changed here does not take it back');
  eq([mergePoll(withTeam, { mtime: 2 }).team, mergePoll(null, copy)], [withTeam.team, null], 'mergePoll: an older server sends no list, and there may be no board');
}

// ── team.ts and assigned.ts: the people and agents ──
{
  const person = (id: string, name: string | null) => ({ id, kind: 'person', name });
  const agent = (id: string, name: string | null) => ({ id, kind: 'agent', name });
  const names = (raw: unknown) => [...readTeam(raw).values()].map(m => `${m.id}:${nameOf(m)}:${m.icon}`);
  const builtIn = ['human:Människa:user', 'code:Code:bot'];
  const table: [unknown, string[], string][] = [
    [undefined, builtIn, 'missing, from an older server'],
    [null, builtIn, 'null'],
    [{ code: 'Robo' }, builtIn, 'an object'],
    ['Robo', builtIn, 'a string'],
    [[null, 5, 'codex', {}, agent('', 'X'), { id: 'x', kind: 'robot', name: 'X' }, { id: 'x', kind: 'agent', name: 5 }], builtIn, 'rows that are not people or agents'],
    [[agent('code', '')], builtIn, 'an empty name'],
    [[person('code', 'Robo'), agent('human', 'Kim')], ['human:Kim:user', 'code:Robo:bot', ...builtIn.slice(2)], 'the kind of a built-in one is fixed'],
    [[person('human', 'Robin'), agent('codex', 'Codex'), person('kim', 'Kim')], ['human:Robin:user', 'kim:Kim:user', ...builtIn.slice(1), 'codex:Codex:bot'], 'people first, then agents'],
    [[agent('chat', 'Carl'), agent('design', 'Design'), person('kim', 'Kim')], ['human:Människa:user', 'kim:Kim:user', 'code:Code:bot', 'chat:Carl:message-circle', 'design:Design:palette'], 'chat and design have their own icons'],
    [[person('design', 'Dora')], ['human:Människa:user', 'design:Dora:user', 'code:Code:bot'], 'a person who is called design has the icon of a person'],
    [[agent('constructor', 'C'), agent('__proto__', 'P')], [...builtIn, 'constructor:C:bot', '__proto__:P:bot'], 'words that an object has'],
  ];
  for (const [raw, out, what] of table) eq(names(raw), out, `readTeam: ${what}`);

  const n = readTeam([agent('code', 'robo')]);
  eq(['me', 'code', 'unknown', 'something', null, undefined].map(lastWriterOf), ['me', 'code', 'unknown', 'unknown', 'unknown', 'unknown'], 'lastWriterOf: only the known writers are named');
  eq(agentName(n, 'code'), 'robo', 'agentName: the name as it is');
  eq(agentName(n, 'code', { capital: true }), 'Robo', 'agentName: a capital at the start of a sentence');
  eq(agentName(n, 'unknown'), 'en agent', 'agentName: unknown id → an agent');
  eq(agentName(n, null, { capital: true }), 'En agent', 'agentName: missing id with a capital');
  eq(['constructor', '__proto__', 'human'].map(id => agentName(n, id)), Array(3).fill('en agent'), 'agentName: a word that an object has, and a person, are not names of agents');
  eq([genitive('Code'), genitive('Robo'), genitive('Klaus'), genitive('Max'), genitive('Fritz')], ['Codes', 'Robos', 'Klaus', 'Max', 'Fritz'],
    'genitive: +s, but not after s, x and z');

  const configured = readTeam([agent('code', 'Robo'), agent('chat', 'Carl')]);
  eq(assignedPanelOptions(configured).map(o => o.label), ['Ej tilldelad', 'Människa', 'Robo', 'Carl'], 'Assigned in the panel: the configured names');
  eq(assignedFilterOptions(configured).map(o => o.label), ['Tilldelad: alla', 'Människa', 'Robo', 'Carl', 'Ej tilldelad'], 'Assigned in the filter: the configured names');
  eq(assignedDefaultOptions(configured).map(o => o.label), ['Ingen', 'Människa', 'Robo', 'Carl'], 'Assigned in the settings: the configured names');
  // A card can have `chat` or `design` when nobody has added them.
  const alone = readTeam(null);
  eq(['chat', 'design', 'grok', 'code', ''].map(v => assignedPanelOptions(alone, v).slice(3).map(o => [o.value, o.label])), [[['chat', 'Chat']], [['design', 'Design']], [], [], []], 'Assigned in the panel: chat and design can be kept on a card that has them');
  eq(assignedPanelOptions(configured, 'chat').map(o => o.label), ['Ej tilldelad', 'Människa', 'Robo', 'Carl'], 'Assigned in the panel: once, with its own name, when it is in the list');
  eq(withUnknownOption(assignedPanelOptions(alone, 'chat'), 'chat').some(o => o.disabled), false, 'Assigned in the panel: and it is not shown as unknown');
  eq(assignedFilterOptions(alone, ['chat', 'Design', 'chat', 'grok']).slice(4).map(o => [o.value, o.label]), [['chat', 'Chat'], ['design', 'Design'], ['grok', 'grok']], 'Assigned in the filter: chat and design with their usual names');
  eq([agentName(alone, 'chat'), authorOf(alone, 'chat'), authorOf(alone, 'design')], ['Chat', { icon: 'message-circle', name: 'Chat' }, { icon: 'palette', name: 'Design' }], 'what chat wrote has its name when nobody has added it');
  eq(assignedForNew('chat', alone), 'code', 'assignedForNew: chat that is not in the list');
  eq(assignedEntry('code', configured), { value: 'code', icon: 'bot', label: 'Robo' }, 'assignedEntry: the card\'s tooltip gets the name');
  eq(assignedEntry(' Code ', configured)?.label, 'Robo', 'assignedEntry: accepts capitals and spaces');
  eq(assignedEntry('unknown', configured), null, 'assignedEntry: unknown value → no icon');
  eq(writerLabel('code', configured), 'Robo', 'writerLabel: the queue banner uses the configured name');
  eq(writerLabel('unknown', configured), 'En agent', 'writerLabel: unknown writer → An agent');

  // The front of the card: only the icon as long as it is enough to tell who it is.
  const onCard = (raw: unknown, values: (string | null | undefined)[]) => values.map(v => { const a = assignedOnCard(v, readTeam(raw)); return a && [a.icon, a.label, a.showName]; });
  eq(onCard([person('human', 'Robin'), agent('code', 'Codex')], ['human', 'code', 'chat', '', null, undefined]),
    [['user', 'Robin', false], ['bot', 'Codex', false], ['message-circle', 'Chat', false], null, null, null], 'card: one person and one agent, only icons');
  eq(onCard([agent('codex', 'Codex')], ['human', 'code', 'codex', 'chat']),
    [['user', 'Människa', false], ['bot', 'Code', true], ['bot', 'Codex', true], ['message-circle', 'Chat', false]], 'card: two agents with the same icon have their names, the others not');
  eq(onCard([person('kim', 'Kim')], ['human', 'kim', 'code']), [['user', 'Människa', true], ['user', 'Kim', true], ['bot', 'Code', false]], 'card: two people have their names');
  eq(onCard([], ['Grok', 'constructor', '__proto__']), [[null, 'Grok', true], [null, 'constructor', true], [null, '__proto__', true]], 'card: an unknown value is shown as it is written');

  // The filter: values that are not in the list come last, once each, and so does the one that is
  // chosen, when somebody has been removed while the filter is on them.
  const tail = (values: (string | undefined)[], chosen = '') => assignedFilterOptions(configured, values, chosen).slice(4).map(o => [o.value, o.label]);
  eq(tail(['Grok', 'code', 'grok', undefined, '', 'ingen', 'constructor']), [['ingen', 'Ej tilldelad'], ['grok', 'Grok'], ['constructor', 'constructor']], 'filter: unknown values last, as they are written');
  eq(tail([], 'kim'), [['ingen', 'Ej tilldelad'], ['kim', 'kim']], 'filter: the chosen value stays in the list when nobody has it');
  eq([tail([], 'ingen').length, tail([], 'code').length], [1, 1], 'CONTROL a chosen value that is in the list is not added');

  // The default assignee can be somebody who has been removed.
  const withCodex = readTeam([agent('codex', 'Codex')]);
  eq([assignedForNew('codex', withCodex), assignedForNew('codex', readTeam([])), assignedForNew('', withCodex), assignedForNew('human', withCodex), assignedForNew('constructor', withCodex)],
    ['codex', 'code', '', 'human', 'code'], 'assignedForNew: somebody who is not in the list becomes code');

  // A field for a name in the settings.
  const kim = readTeam([person('kim', 'Kim')]).get('kim')!, code = configured.get('code')!, chat = configured.get('chat')!;
  const does = (m: typeof kim, text: string) => { const op = renameOp(m, text); return op && [op.action, op.action === 'rename' ? op.name : op.action === 'delete' ? op.member.id : null]; };
  eq([does(code, ' Codex '), does(code, ' Robo '), does(code, ' '), does(chat, ''), does(kim, '')],
    [['rename', 'Codex'], null, ['delete', 'code'], ['rename', ''], ['rename', '']], 'renameOp: an empty field gives a built-in one its usual name, and the server refuses it for another');

  // The server's refusals in the settings. The built-in ones have their label in the language.
  const refused = (code: string, params: object, status = 409) => teamErrorText({ status, body: { error: 'English', code, params }, message: 'English' }, configured);
  eq(refused('team-name-same', { id: 'human', who: 'human' }), 'Människa heter redan så.', 'teamErrorText: a built-in one without a name');
  eq(refused('team-name-same', { id: 'code', who: 'Robo' }), 'Robo heter redan så.', 'teamErrorText: one with a name');
  eq(teamErrorText({ message: 'Failed to fetch' }, configured), t('columnForm.noServer'), 'teamErrorText: no answer');
  eq(teamErrorText({ status: 500, body: { error: 'x' }, message: 'x' }, configured), 'Kunde inte spara ändringen: x', 'teamErrorText: another error');
  const left = [{ project: 'Q', cards: 2, error: 'English', code: 'project-paused', params: { project: 'Q' } }, { project: 'R', title: 'Card', cards: 1, error: 'only here', code: 'newer' }];
  eq(teamErrorText({ status: 409, body: { error: 'English', code: 'team-cards-left', params: { id: 'chat', who: 'Kalle' }, left }, message: 'English' }, configured),
    `Kalle är kvar i listan. De här projekten återstår:\n• ${t('serverText.project-paused', { project: 'Q' })}\n• R – Card: only here`, 'teamErrorText: the projects that are left, one on each line, each with its name once');
  const late = { status: 409, body: { error: 'English', code: 'team-has-cards', params: { id: 'chat', who: 'Kalle', count: 1 }, moved: { cards: 4, projects: 2 } } };
  eq(teamErrorText(late, configured), 'Kalle har aktiva kort kvar: 1. Välj vem som ska få dem. 4 kort är flyttade.', 'teamErrorText: what was moved before the error');
  eq(teamErrorText({ status: 503, body: { error: 'no list. Cards that were moved: 1 card', moved: { cards: 1, projects: 1 } } }, configured), 'Kunde inte spara ändringen: no list. Cards that were moved: 1 card', 'teamErrorText: … and once, when the text of the server says it');
  eq(teamErrorText({ message: 'Failed to fetch' }, configured, true), t('team.noAnswer'), 'teamErrorText: no answer when cards were on their way');
  const list = [{ id: 'kim', cards: 3, projects: 2 }, { id: 'bo', cards: 3 }];
  eq([openCardsOf(list, 'kim'), openCardsOf(list, 'bo'), openCardsOf(list, 'stina'), openCardsOf(undefined, 'kim')], [{ cards: 3, projects: 2 }, null, null, null], 'openCardsOf: the numbers, and null from an older server');
}

// ── boardFilter.ts ── The expected values are written out, not worked out from the
// module's constants: a test that asks the module for the answer never fails.
{
  const NO_FILTER = { searchTerm: '', priorityFilter: '', typeFilter: '', assignedFilter: '' };
  eq(EMPTY_FILTERS, NO_FILTER, 'EMPTY_FILTERS: the four filter fields, all empty');
  eq(isFilterActive(NO_FILTER), false, 'isFilterActive: nothing set → not active');
  // Each of the four fields on its own: if one is forgotten, saving would archive from Done
  // while that filter hides cards.
  eq(isFilterActive({ ...NO_FILTER, searchTerm: 'x' }), true, 'isFilterActive: only a search term');
  eq(isFilterActive({ ...NO_FILTER, priorityFilter: 'high' }), true, 'isFilterActive: only value');
  eq(isFilterActive({ ...NO_FILTER, typeFilter: 'bug' }), true, 'isFilterActive: only type');
  eq(isFilterActive({ ...NO_FILTER, assignedFilter: 'code' }), true, 'isFilterActive: only assignee');
  eq(isFilterActive({ ...NO_FILTER, assignedFilter: 'ingen' }), true, 'isFilterActive: "unassigned" is an active filter');

  eq(activeFilterCount(NO_FILTER), 0, 'activeFilterCount: nothing set → 0');
  eq(activeFilterCount({ ...NO_FILTER, searchTerm: 'x' }), 0, 'activeFilterCount: the search is not counted');
  eq(activeFilterCount({ searchTerm: 'x', priorityFilter: 'high', typeFilter: 'bug', assignedFilter: 'chat' }), 3,
    'activeFilterCount: value, type and assignee are counted');
  eq(activeFilterCount({ ...NO_FILTER, assignedFilter: 'ingen' }), 1, 'activeFilterCount: only assignee → 1');

  const card = (id, extra = {}) => ({ id, title: id, description: '', ...extra });
  const heading = (id, title) => ({ id, title, isHeader: true, headingLevel: 3 });

  eq(countCards([
    { id: 'a', cards: [heading('h1', 'Section'), card('k1'), card('k2')] },
    { id: 'b', cards: [card('k3'), heading('h2', 'Empty section')] },
  ]), 3, 'countCards: headings are not counted');
  eq(countCards([]), 0, 'countCards: no columns → 0');

  // The assignee filter: exact, without regard to case on the card.
  const f = v => ({ ...NO_FILTER, assignedFilter: v });
  eq(cardMatchesFilters(card('k', { assigned: 'code' }), f('code')), true, 'assigned code matches code');
  eq(cardMatchesFilters(card('k', { assigned: 'Code' }), f('code')), true, 'assigned code matches Code (a capital on the card)');
  eq(cardMatchesFilters(card('k', { assigned: 'chat' }), f('code')), false, 'assigned code does not match chat');
  eq(cardMatchesFilters(card('k'), f('code')), false, 'assigned code does not match a card without an assignee');
  // Unassigned: the field is missing or empty, and only that.
  eq(cardMatchesFilters(card('k'), f('ingen')), true, 'unassigned matches a card without the field');
  eq(cardMatchesFilters(card('k', { assigned: '' }), f('ingen')), true, 'unassigned matches an empty field');
  eq(cardMatchesFilters(card('k', { assigned: '  ' }), f('ingen')), true, 'unassigned matches a field with only spaces');
  eq(cardMatchesFilters(card('k', { assigned: 'human' }), f('ingen')), false, 'unassigned does not match an assigned card');
  eq(cardMatchesFilters(card('k', { description: 'Tilldelad: ingen' }), f('ingen')), true,
    'unassigned reads the field, not the text (a card without the field matches)');
  eq(cardMatchesFilters(card('k', { assigned: 'code', description: 'Tilldelad: ingen' }), f('ingen')), false,
    'unassigned: the text "Tilldelad: ingen" does not make an assigned card unassigned');
  // AND with the other filters.
  eq(cardMatchesFilters(card('k', { assigned: 'code', type: 'bug' }), { ...f('code'), typeFilter: 'story' }), false,
    'assignee AND type: both must match');
  eq(['discuss', 'design'].map(typeFilter => ['discuss', 'design', 'task'].filter(type => cardMatchesFilters(card('k', { type }), { ...f(''), typeFilter }))), [['discuss'], ['design']], 'type: discuss and design each match their own');
  eq(cardMatchesFilters(card('k', { assigned: 'code', type: 'bug' }), { ...f('code'), typeFilter: 'bug' }), true,
    'assignee AND type: both match');

  // Headings are only shown with a match under them, or when the search matches the
  // heading.
  const column = [
    heading('h1', 'Design'), card('k1', { assigned: 'code' }),
    heading('h2', 'Operations'), card('k2'), card('k3', { assigned: 'chat' }),
  ];
  eq(filterCardsKeepingParentHeaders(column, f('ingen')).map(c => c.id), ['h2', 'k2'],
    'unassigned: only cards without an assignee and the heading above them, a heading without a match is hidden');
  eq(filterCardsKeepingParentHeaders(column, f('code')).map(c => c.id), ['h1', 'k1'],
    'assigned code: the card and its heading');
  eq(filterCardsKeepingParentHeaders(column, { ...f('design') }).map(c => c.id), [],
    'assignee without a match: neither cards nor headings');
  eq(filterCardsKeepingParentHeaders(column, { ...f('chat'), searchTerm: 'design' }).map(c => c.id), ['h1'],
    'a heading that the search matches is shown also when the assignee filter hides the cards under it');
}

// ── assigned.ts: compared with the server's list ── EQUAL in both directions, so that a
// value added on only one side fails.
{
  eq(ASSIGNED_VALUES, VALID_ASSIGNED, 'assigned.ts: the same values in the same order as the server\'s VALID_ASSIGNED');
  eq(ASSIGNED_VALUES, ['human', 'code'], 'assigned.ts: the two who can always be assigned');
  eq(ASSIGNED_PANEL_OPTIONS.map(o => o.value), ['', 'human', 'code'], 'the panel\'s list: empty first');
  eq(ASSIGNED_PANEL_OPTIONS[0].label, 'Ej tilldelad', 'the empty choice in the panel has the label Ej tilldelad');
  eq(ASSIGNED_FILTER_OPTIONS.map(o => o.value), ['', 'human', 'code', 'ingen'],
    'the filter\'s list: all, each of them, unassigned');
  eq([ASSIGNED_FILTER_OPTIONS[0].label, ASSIGNED_FILTER_OPTIONS[3].label], ['Tilldelad: alla', 'Ej tilldelad'],
    'the ends of the filter\'s list: Tilldelad: alla and Ej tilldelad');
  eq(ASSIGNED_DEFAULT_OPTIONS.map(o => o.value), ['', 'human', 'code'], 'the list in the settings: empty first');
  eq(ASSIGNED_DEFAULT_OPTIONS[0].label, 'Ingen', 'the empty choice in the settings has the label Ingen');
  // The filter's value for unassigned must never be a real value.
  eq(VALID_ASSIGNED.includes('ingen'), false, '"ingen" is a filter value, not somebody to assign');
}

// ── fieldValues.ts: the Swedish words, compared with the server's table ── The server
// sends English words. The client always reads the Swedish ones: in a draft, in a stored
// setting, from an older server.
{
  // EQUAL to the server's table: a word on only one side fails.
  const fromServer = {};
  for (const key of ['Value', 'Assigned'] as const) {
    for (const v of acceptedFieldValues(key)) {
      const en = canonicalFieldValue(key, v);
      if (en !== v) fromServer[v] = en;
    }
  }
  eq(Object.entries(SWEDISH_VALUE_WORDS).sort(), Object.entries(fromServer).sort(),
    'fieldValues.ts: the same Swedish and English words as the server\'s fields.ts');
  // Written out, so that a row removed on BOTH sides fails too.
  eq(['hög', 'medel', 'låg', 'människa', 'Hög', ' LÅG ', 'high', 'human', 'code', 'robot', '', null, undefined].map(englishValue),
    ['high', 'medium', 'low', 'human', 'high', 'low', 'high', 'human', 'code', 'robot', '', '', ''],
    'englishValue: Swedish words become English in any case, everything else only lower case and trimmed');

  const NO_FILTER = { searchTerm: '', priorityFilter: '', typeFilter: '', assignedFilter: '' };
  const k = (fields) => ({ id: 'k', title: 'K', ...fields });
  // The card's value in both languages and an English filter value.
  eq(['high', 'hög', 'Hög', 'medium', 'low', undefined].map(p => cardMatchesFilters(k({ priority: p }), { ...NO_FILTER, priorityFilter: 'high' })),
    [true, true, true, false, false, false], 'the value filter high matches high and hög, nothing else');
  // A filter value stored in Swedish.
  eq(cardMatchesFilters(k({ priority: 'high' }), { ...NO_FILTER, priorityFilter: 'hög' }), true, 'a Swedish filter value matches an English card');
  eq(['human', 'människa', 'Människa', 'code', undefined].map(a => cardMatchesFilters(k({ assigned: a }), { ...NO_FILTER, assignedFilter: 'human' })),
    [true, true, true, false, false], 'the assignee filter human matches human and människa, nothing else');
  eq(['human', 'människa', 'code', undefined].map(a => cardMatchesFilters(k({ assigned: a }), { ...NO_FILTER, assignedFilter: 'människa' })),
    [true, true, false, false], 'a Swedish filter value: människa matches human and människa, nothing else');
  eq(cardMatchesFilters(k({ assigned: 'människa' }), { ...NO_FILTER, assignedFilter: 'ingen' }), false, 'unassigned does not match a card with människa');
  eq([assignedEntry('human')?.value, assignedEntry('människa')?.value, assignedEntry('Människa ')?.value, assignedEntry('robot')],
    ['human', 'human', 'human', null], 'assignedEntry: människa and human give the same entry');
}

// ── valueColors.ts: the edge of the card and the dot in the list view ── Exactly the
// server's values: one without a colour would not be seen on the board.
{
  eq([...PRIORITY_STRIPE.keys()], VALID_PRIORITIES, 'valueColors.ts: the edge has a colour for exactly the server\'s values');
  eq([...VALUE_DOTS.keys()], VALID_PRIORITIES, 'valueColors.ts: the dot has a colour for exactly the server\'s values');
  const words = ['high', 'medium', 'low', 'hög', 'Medel', 'LÅG'];
  eq(words.map(priorityStripeClass), ['bg-(--prio-high)', 'bg-(--prio-medium)', 'bg-(--prio-low)', 'bg-(--prio-high)', 'bg-(--prio-medium)', 'bg-(--prio-low)'],
    'priorityStripeClass: both languages, in any case');
  eq(words.map(valueDotColor), ['#EF4444', '#F59E0B', '#10B981', '#EF4444', '#F59E0B', '#10B981'], 'valueDotColor: both languages, in any case');
  eq(priorityStripeClass('hög (see below)'), 'bg-(--prio-high)', 'priorityStripeClass: the first word of the value decides');
  const none = ['constructor', '__proto__', 'toString', 'urgent', '', null, undefined];
  eq(none.map(priorityStripeClass), none.map(() => null), 'priorityStripeClass: an unknown value and names on Object.prototype give no colour');
  eq(none.map(valueDotColor), none.map(() => null), 'valueDotColor: an unknown value and names on Object.prototype give no colour');
}

// ── doneKeep.ts: compared with the server's limit ── The menu must never show a limit that
// the server does not use.
{
  eq(DONE_KEEP_CHOICES, [...SERVER_DONE_KEEP], 'doneKeep.ts: the same choices as the server\'s DONE_KEEP_CHOICES');
  eq(DONE_KEEP_DEFAULT, DONE_ARCHIVE_LIMIT, 'doneKeep.ts: the same default as the server\'s DONE_ARCHIVE_LIMIT');
  const samples = [5, 10, 20, 50, undefined, null, 7, '20', 0];
  eq(samples.map(normalizeDoneKeep), samples.map(serverNormalizeDoneKeep), 'doneKeep.ts: normalizes every value like the server');
  eq(samples.map(normalizeDoneKeep), [5, 10, 20, 50, 10, 10, 10, 10, 10], 'doneKeep.ts: the result');
}

// ── useAnchoredPopover.ts: anchoredPosition ── The expected values are written out.
{
  const rect = (left, right, bottom = 40) => ({ left, right, bottom });
  eq(anchoredPosition(rect(100, 140), { align: 'left', width: 300, viewportWidth: 1280 }), { left: 100, top: 44 },
    'anchoredPosition: left aligned under the anchor, 4 px between');
  eq(anchoredPosition(rect(1200, 1270), { align: 'right', width: 264, viewportWidth: 1280 }), { left: 1006, top: 44 },
    'anchoredPosition: right aligned, the right edge of the menu at the anchor\'s');
  eq(anchoredPosition(rect(1100, 1140), { align: 'left', width: 300, viewportWidth: 1280 }), { left: 972, top: 44 },
    'anchoredPosition: left aligned without room is pushed to the right edge (8 px margin)');
  eq(anchoredPosition(rect(10, 54), { align: 'right', width: 264, viewportWidth: 390 }), { left: 8, top: 44 },
    'anchoredPosition: right aligned that sticks out to the left is pushed to the left edge');
  eq(anchoredPosition(rect(338, 382), { align: 'right', width: 264, viewportWidth: 390 }), { left: 118, top: 44 },
    'anchoredPosition: phone width, the button to the right, the menu fits');
  eq(anchoredPosition(rect(100, 140), { align: 'left', width: 300, viewportWidth: 280 }), { left: 8, top: 44 },
    'anchoredPosition: the window narrower than the menu, the left margin wins');
  eq(anchoredPosition(rect(100, 140, 90), { align: 'left', width: 300, viewportWidth: 1280, gap: 10 }), { left: 100, top: 100 },
    'anchoredPosition: the top follows the lower edge of the anchor plus gap');

  // With viewportHeight the menu turns upwards when there is no room below. The window is
  // 1280×800 unless stated.
  const r2 = (top, bottom) => ({ left: 100, right: 140, top, bottom });
  const o = (vh) => ({ align: 'left', width: 248, viewportWidth: 1280, viewportHeight: vh });
  eq(anchoredPosition(r2(100, 140), o(800)), { left: 100, top: 144, maxHeight: 480 },
    'anchoredPosition: room below: under the anchor, maxHeight 60 % of the window');
  eq(anchoredPosition(r2(700, 730), o(800)), { left: 100, bottom: 104, maxHeight: 480 },
    'anchoredPosition: the anchor near the bottom: the menu opens above (bottom = the distance to the top of the anchor + gap)');
  eq(anchoredPosition(r2(300, 330), o(500)), { left: 100, bottom: 204, maxHeight: 288 },
    'anchoredPosition: less than 240 px free below and more above: above, maxHeight = what is free above');
  eq(anchoredPosition(r2(150, 180), o(400)), { left: 100, top: 184, maxHeight: 208 },
    'anchoredPosition: little room both ways: the larger side wins, maxHeight = what is free below');
}

// ── settings.ts: default assignee ──
{
  eq(normalizeDefaultAssigned(undefined), 'code', 'defaultAssigned: missing → code (the default)');
  eq(normalizeDefaultAssigned(null), 'code', 'defaultAssigned: null → code');
  eq(normalizeDefaultAssigned(''), '', 'defaultAssigned: an empty string is the choice None, not a missing value');
  eq(normalizeDefaultAssigned('chat'), 'chat', 'defaultAssigned: a known value is kept');
  eq(normalizeDefaultAssigned('human'), 'human', 'defaultAssigned: human is kept');
  eq(normalizeDefaultAssigned('människa'), 'human', 'defaultAssigned: a stored människa is read as human');
  eq(normalizeDefaultAssigned('codex'), 'codex', 'defaultAssigned: somebody that only some projects have is kept');
  eq(normalizeDefaultAssigned('not an id'), 'code', 'defaultAssigned: something that is not an id → code');
  eq(normalizeDefaultAssigned('ingen'), 'code', 'defaultAssigned: the filter value "ingen" cannot be assigned → code');
  eq(normalizeDefaultAssigned(['chat']), 'code', 'defaultAssigned: wrong type → code');

  eq(settingsFromUiState(null), { defaultAssigned: 'code', theme: 'system', boardName: 'Wahssboard' }, 'settingsFromUiState: no answer → the default');
  eq(settingsFromUiState({ hiddenProjects: [] }), { defaultAssigned: 'code', theme: 'system', boardName: 'Wahssboard' }, 'settingsFromUiState: a state without the key → the default');
  eq(settingsFromUiState({ defaultAssigned: '' }), { defaultAssigned: '', theme: 'system', boardName: 'Wahssboard' }, 'settingsFromUiState: None is kept');
  eq(settingsFromUiState({ defaultAssigned: 'design', doneKeep: 20 }), { defaultAssigned: 'design', theme: 'system', boardName: 'Wahssboard' },
    'settingsFromUiState: only the fields the module knows are included');

  const storage = (start?) => {
    const m = new Map(Object.entries(start || {}));
    return { m, getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
  };
  eq(readCachedSettings(storage()), { defaultAssigned: 'code', theme: 'system', boardName: 'Wahssboard' }, 'readCachedSettings: empty cache → the default');
  eq(readCachedSettings(storage({ 'wahss.settings': '{"defaultAssigned":"chat"}' })), { defaultAssigned: 'chat', theme: 'system', boardName: 'Wahssboard' },
    'readCachedSettings: reads the key wahss.settings');
  eq(readCachedSettings(storage({ 'wahss.settings': '{"defaultAssigned":""}' })), { defaultAssigned: '', theme: 'system', boardName: 'Wahssboard' },
    'readCachedSettings: None is kept through the cache');
  eq(readCachedSettings(storage({ 'wahss.settings': '{broken' })), { defaultAssigned: 'code', theme: 'system', boardName: 'Wahssboard' },
    'readCachedSettings: broken JSON → the default');
  eq(readCachedSettings({ getItem() { throw new Error('private mode'); } }), { defaultAssigned: 'code', theme: 'system', boardName: 'Wahssboard' },
    'readCachedSettings: storage that throws → the default');

  const l = storage();
  writeCachedSettings(l, { defaultAssigned: 'människa', doneKeep: 50 });
  eq(l.m.get('wahss.settings'), '{"defaultAssigned":"human","theme":"system","boardName":"Wahssboard"}', 'writeCachedSettings: stores only the fields the module knows (not doneKeep), and människa as human');
  eq(readCachedSettings(l), { defaultAssigned: 'human', theme: 'system', boardName: 'Wahssboard' }, 'writeCachedSettings → readCachedSettings: the value comes back');
  let threw = false;
  try { writeCachedSettings({ setItem() { throw new Error('full'); } }, { defaultAssigned: 'chat' }); } catch { threw = true; }
  eq(threw, false, 'writeCachedSettings: storage that throws does not stop the app');
}

// ── settings.ts: no storage at all ── App sends null when the browser refuses access to
// localStorage.
{
  eq(readCachedSettings(null), { defaultAssigned: 'code', theme: 'system', boardName: 'Wahssboard' }, 'readCachedSettings: null as storage → the default');
  let threw = false;
  try { writeCachedSettings(null, { defaultAssigned: 'chat' }); } catch { threw = true; }
  eq(threw, false, 'writeCachedSettings: null as storage does not stop the app');
}

// ── projectTabs.ts ── The projects as /api/projects gives them: name, and whether PLAN.md
// exists.
{
  const P = (name, exists = true) => ({ name, exists });
  const config = [P('Alfa'), P('Bravo'), P('Charlie'), P('Delta')];
  const name = list => list.map(p => p.name);

  // Order
  eq(name(orderProjects(config, [])), ['Alfa', 'Bravo', 'Charlie', 'Delta'], 'orderProjects: empty order → the order of the config');
  eq(name(orderProjects(config, ['Charlie', 'Alfa'])), ['Charlie', 'Alfa', 'Bravo', 'Delta'],
    'orderProjects: names missing in the order go last, in the order of the config');
  eq(name(orderProjects(config, ['Removed', 'Delta', 'Alfa', 'Bravo', 'Charlie'])), ['Delta', 'Alfa', 'Bravo', 'Charlie'],
    'orderProjects: a name that is not in the config is left out');
  eq(orderProjects([], ['Alfa']), [], 'orderProjects: no projects → empty list');

  // What is stored is the unpinned projects, under the old key hiddenProjects.
  const oldHidden = new Set(['Bravo', 'Delta']);
  eq(name(orderProjects(config, ['Charlie', 'Alfa', 'Bravo', 'Delta']).filter(p => isPinned(oldHidden, p.name))), ['Charlie', 'Alfa'],
    'the stored key: the pinned tabs are exactly those not in hiddenProjects, in order');
  eq([isPinned(oldHidden, 'Alfa'), isPinned(oldHidden, 'Bravo')], [true, false], 'isPinned: in the set = unpinned');

  // Pin
  {
    const order = ['Alfa', 'Bravo', 'Charlie', 'Delta'];
    const r = pin(order, oldHidden, 'Delta');
    eq(r.order, ['Delta', 'Alfa', 'Bravo', 'Charlie'], 'pin: the pinned project goes first');
    eq([...r.hidden], ['Bravo'], 'pin: the project leaves the unpinned set');
    eq([order, [...oldHidden]], [['Alfa', 'Bravo', 'Charlie', 'Delta'], ['Bravo', 'Delta']], 'pin: the arguments are not changed');
    eq(name(orderProjects(config, r.order).filter(p => isPinned(r.hidden, p.name))), ['Delta', 'Alfa', 'Charlie'],
      'pin: the tab row afterwards: the new one first, the others in their order');
  }
  {
    // Empty order: the user has not sorted anything yet.
    const r = pin([], new Set(['Charlie']), 'Charlie');
    eq(r.order, ['Charlie'], 'pin with an empty order: only the pinned name is stored');
    eq(name(orderProjects(config, r.order)), ['Charlie', 'Alfa', 'Bravo', 'Delta'],
      'pin with an empty order: the pinned one first, the rest in the order of the config');
  }
  eq(pin(['Alfa', 'Bravo'], new Set(), 'Bravo').order, ['Bravo', 'Alfa'], 'pin of an already pinned project moves it first without a duplicate');

  // Unpin
  {
    const h = new Set(['Bravo']);
    const r = unpin(h, 'Alfa');
    eq([...r].sort(), ['Alfa', 'Bravo'], 'unpin: the project is added to the unpinned set');
    eq([...h], ['Bravo'], 'unpin: the argument is not changed');
    eq(unpin(h, 'Bravo') === h, true, 'unpin of an already unpinned project gives the SAME set (nothing to write)');
  }

  // Which project is open
  const sorted = orderProjects(config, []);
  eq(resolveCurrent('Bravo', sorted, new Set()), { next: 'Bravo', fileMissing: false }, 'resolveCurrent: a pinned project that exists stays');
  eq(resolveCurrent('Bravo', sorted, new Set(['Bravo'])), { next: 'Bravo', fileMissing: false },
    'resolveCurrent: an UNPINNED project stays too, unpinning the open tab does not move the user');
  eq(resolveCurrent('Bravo', sorted, new Set(['Alfa', 'Bravo', 'Charlie', 'Delta'])), { next: 'Bravo', fileMissing: false },
    'resolveCurrent: nothing pinned at all, the open project stays');
  eq(resolveCurrent(null, sorted, new Set(['Alfa'])), { next: 'Bravo', fileMissing: false },
    'resolveCurrent: nothing chosen → the first PINNED project');
  eq(resolveCurrent(null, sorted, new Set(['Alfa', 'Bravo', 'Charlie', 'Delta'])), { next: 'Alfa', fileMissing: false },
    'resolveCurrent: nothing chosen and nothing pinned → the first project that exists');
  eq(resolveCurrent('Removed', sorted, new Set()), { next: 'Alfa', fileMissing: false },
    'resolveCurrent: the project is not in the config → the fallback, and the memory may be overwritten');
  {
    const withMissing = orderProjects([P('Alfa'), P('Bravo', false), P('Charlie')], []);
    eq(resolveCurrent('Bravo', withMissing, new Set()), { next: 'Alfa', fileMissing: true },
      'resolveCurrent: the file is missing for the moment → the fallback and fileMissing');
    eq(resolveCurrent('Bravo', withMissing, new Set(['Bravo'])), { next: 'Alfa', fileMissing: true },
      'resolveCurrent: fileMissing applies to an unpinned project too');
    eq(resolveCurrent(null, orderProjects([P('Alfa', false), P('Bravo')], []), new Set()), { next: 'Bravo', fileMissing: false },
      'resolveCurrent: the fallback skips projects whose file is missing');
    eq(resolveCurrent('Alfa', orderProjects([P('Alfa', false)], []), new Set()), { next: null, fileMissing: true },
      'resolveCurrent: no project exists on disk → null');
  }
  eq(resolveCurrent('Alfa', [], new Set()), { next: null, fileMissing: false }, 'resolveCurrent: empty project list → null');

  // Which project App shows
  {
    const bravoGone = [P('Alfa'), P('Bravo', false), P('Charlie')], allGone = [P('Alfa', false), P('Bravo', false)];
    const show = (current, projects, opened = null, hidden = []) => { const { target, keepMemory } = projectToShow(current, projects, new Set(hidden), opened); return [target, keepMemory]; };
    eq(show('Charlie', bravoGone, 'Charlie'), ['Charlie', false], 'projectToShow: a project whose file exists stays');
    eq(show('Bravo', bravoGone, 'Bravo'), ['Bravo', true], 'projectToShow: the file of the open project goes away → the user stays, and the memory is kept');
    eq(show('Bravo', bravoGone, 'Bravo', ['Bravo']), ['Bravo', true], 'projectToShow: … also when it is unpinned');
    eq(show('Bravo', bravoGone, 'Alfa'), ['Alfa', true], 'projectToShow: a project without a file that never was open → another one, and the memory is kept');
    eq(show('Bravo', [P('Alfa')], 'Bravo'), ['Alfa', false], 'projectToShow: the open project leaves the config → another one');
    eq(show('Bravo', allGone), ['Bravo', true], 'projectToShow: no file exists and one is chosen → that one, not the first');
    eq(show(null, allGone), ['Alfa', false], 'projectToShow: no file exists and nothing is chosen → the first');
    eq(show('Removed', allGone), ['Alfa', false], 'projectToShow: no file exists and the chosen one is not in the config → the first');
  }

  // The project in the address
  eq(['#project=Alfa', '#project=K%C3%B6rschema', '#project=a%23b', '', '#', '#other', '#project=', '#project=overview'].map(projectInHash),
    ['Alfa', 'Körschema', 'a#b', null, null, null, null, null], 'projectInHash: the name, decoded, or null');
  eq(['#project=100%', '#project=%E0%A4%A'].map(projectInHash), ['100%', '%E0%A4%A'], 'projectInHash: a % that encodes nothing is taken as it is');

  // The search in the project menu
  {
    const all = [P('Kokeshi'), P('Photobook'), P('Körschema'), P('Åland', false)];
    const matches = q => name(searchProjects(all, q));
    eq(matches('ko'), ['Kokeshi', 'Körschema'], 'searchProjects: part of the name, whatever accents the name has');
    eq(matches('KÖ'), ['Kokeshi', 'Körschema'], 'searchProjects: … and whatever case or accents the search has');
    eq(matches('ko\u0308rs'), ['Körschema'], 'searchProjects: an ö written as o plus dots is the same letter');
    eq(matches('  photo '), ['Photobook'], 'searchProjects: spaces around the search do not count');
    eq(matches('  '), ['Kokeshi', 'Photobook', 'Körschema', 'Åland'], 'searchProjects: only spaces → all, in the same order');
    eq(matches('alan'), ['Åland'], 'searchProjects: a project whose file is missing is found too');
    eq(matches('sailing'), [], 'searchProjects: no match → empty list');
    eq(matches('.*'), [], 'searchProjects: characters with a special meaning are searched as text');
  }

  // Tabs out of view: five tabs of 100 px with 2 px between (0–508).
  {
    const five = [0, 1, 2, 3, 4].map(i => ({ left: i * 102, width: 100 }));
    eq(countHiddenTabs(five, { left: 0, width: 508 }), 0, 'countHiddenTabs: all fit → 0');
    eq(countHiddenTabs(five, { left: 0, width: 507 }), 0, 'countHiddenTabs: one pixel of rounding is not cut off');
    eq(countHiddenTabs(five, { left: 0, width: 450 }), 1, 'countHiddenTabs: a tab that is cut off counts');
    eq(countHiddenTabs(five, { left: 0, width: 250 }), 3, 'countHiddenTabs: cut off and completely hidden ones count');
    eq(countHiddenTabs(five, { left: 258, width: 250 }), 3, 'countHiddenTabs: … also those scrolled out to the left');
    eq(countHiddenTabs(five, { left: 150, width: 200 }), 4, 'countHiddenTabs: cut off at both ends');
    eq(countHiddenTabs(five, { left: 0, width: 440, spare: 68 }), 0, 'countHiddenTabs: if all fit without the button → 0, so that the button does not keep itself there');
    eq(countHiddenTabs(five, { left: 0, width: 440, spare: 67 }), 0, 'countHiddenTabs: … also when the rounding takes a pixel');
    eq(countHiddenTabs(five, { left: 0, width: 440, spare: 66 }), 1, 'countHiddenTabs: … but not when there is too little room without the button too');
    eq(countHiddenTabs([], { left: 0, width: 0 }), 0, 'countHiddenTabs: no tabs → 0');
    eq(revealTab(five[1], { left: 0, width: 250 }), 0, 'revealTab: a tab that is completely seen does not scroll the row');
    eq(revealTab(five[4], { left: 0, width: 250 }), 258, 'revealTab: a tab to the right ends up at the right edge');
    eq(revealTab(five[1], { left: 258, width: 250 }), 102, 'revealTab: a tab to the left ends up at the left edge');
    eq(revealTab(five[1], { left: 0, width: 60 }), 102, 'revealTab: a tab wider than the row shows its start');
  }
}

// ── boardRead.ts: a reading of the board that fails ──
{
  const gone = { status: 404, message: 'PLAN.md is missing', body: { code: 'plan-missing', path: '/p/PLAN.md' } };
  const unreadable = { status: 403, message: 'not readable', body: { code: 'file-unreadable' } };
  eq([gone, unreadable, { status: 404, body: {} }, new Error('the network'), null].map(missingPlanPath), ['/p/PLAN.md', null, null, null, null], 'missingPlanPath: only for a missing PLAN.md, null for another error');
  const read = (e, hasBoard, misses = 0) => { const r = failedRead(e, { hasBoard, misses }); return [r.misses, r.show]; };
  eq([read(gone, true), read(gone, true, 1)], [[1, null], [2, 'page']], 'failedRead: the file is missing: the board stays, and the page comes at the next reading');
  eq(read(gone, false), [1, 'page'], 'failedRead: the file is missing and there is no board → the page at once');
  eq([read(unreadable, true, 1), read(unreadable, false)], [[0, 'message'], [0, 'page']], 'failedRead: a file that cannot be read is told on the board, or on the page');
  eq([500, 422, 429].map(status => read({ status, message: 'x' }, true)[1]), ['message', 'message', null], 'failedRead: which answers are shown on a board');
  eq([read(new Error('the network'), true, 1), read(new Error('the network'), false)], [[1, null], [0, null]], 'failedRead: a network error is silent and counts as no reading');
  let time = 0;
  const readings = oneAtATime(30, () => time), first = readings.begin();
  time = 29;
  eq(readings.begin(), null, 'oneAtATime: nothing new is asked while a reading is out');
  time = 30;
  const second = readings.begin();
  first.end();
  eq([first.isNewest(), readings.begin()], [true, null], 'oneAtATime: a late answer is used when no later reading has answered, and its end does not end the next');
  time = 60;
  const third = readings.begin();
  eq([third.isNewest(), second.isNewest()], [true, false], 'oneAtATime: … but not after a later one');
  third.end();
  const fourth = readings.begin(), fifth = readings.begin(true);
  eq([fourth.isNewest(), fifth.isNewest()], [false, true], 'oneAtATime: a reading that is started again replaces the one that is out, also when that one answers first');
  fifth.end();
  eq(readings.begin() !== null, true, 'oneAtATime: the next one starts when the reading has ended');
}

// ── panelSize.ts: the size of the card panel, in this browser ──
{
  const owned = globalThis.localStorage;
  const m = installStorage();
  eq(readPanelLarge(), false, 'panelSize: at the side the first time');
  savePanelLarge(true);
  eq([m.get(PANEL_SIZE_KEY), readPanelLarge()], ['large', true], 'panelSize: large is stored');
  m.set(PANEL_SIZE_KEY, 'side');
  eq(readPanelLarge(), false, 'panelSize: the choice of another tab applies to the next card');
  m.set(PANEL_SIZE_KEY, 'huge');
  eq(readPanelLarge(), false, 'panelSize: an unknown value gives the side');

  // A full disk: reading gives the old value, but the last choice applies.
  m.set(PANEL_SIZE_KEY, 'side');
  const write = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('full'); };
  savePanelLarge(true);
  eq(readPanelLarge(), true, 'panelSize: a choice that could not be stored applies until the page is reloaded');
  localStorage.setItem = write;
  savePanelLarge(false);
  eq([m.get(PANEL_SIZE_KEY), readPanelLarge()], ['side', false], 'panelSize: … and is forgotten when storing works again');
  m.set(PANEL_SIZE_KEY, 'large');
  eq(readPanelLarge(), true, 'panelSize: … so that the stored one is read');

  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } } as any;
  eq(readPanelLarge(), false, 'panelSize: storage that throws gives the side');
  savePanelLarge(true);
  eq(readPanelLarge(), true, 'panelSize: … and the choice still applies');
  globalThis.localStorage = owned;
}

// ── uiState.ts: the settings are read, not streamed ──
{
  const page = new EventTarget() as any, real = globalThis.fetch;
  page.visibilityState = 'visible';
  const g = globalThis as any;
  const had = { document: g.document, window: g.window, EventSource: g.EventSource, setInterval: g.setInterval };
  let interval = () => {};
  g.setInterval = (fn: () => void) => { interval = fn; return 0; };
  let streams = 0;
  g.document = page; g.window = new EventTarget();
  g.EventSource = class { constructor() { streams++; } close() {} };
  // The test answers each request by hand.
  const asked: { method: string; body: any; answer: (state: any) => void }[] = [];
  g.fetch = (_url: string, o?: any) => new Promise(ok => { asked.push({ method: o?.method ?? 'GET', body: o?.body && JSON.parse(o.body), answer: state => ok({ ok: state !== null, json: async () => state }) }); });
  const turn = () => new Promise(r => setTimeout(r, 0));
  const shown = (state = 'visible') => { page.visibilityState = state; page.dispatchEvent(new Event('visibilitychange')); };
  const got: any[] = [];
  const stop = subscribeUiState(s => got.push(s.theme));
  shown(); asked.shift()!.answer({ theme: 'dark' }); await turn();
  shown(); asked.shift()!.answer({ theme: 'dark' }); await turn();
  eq([got, streams], [['dark'], 0], 'uiState: the first state and then only a changed one, without a stream');
  shown(); asked.shift()!.answer(null); await turn();
  shown(); asked.shift()!.answer({ theme: 'light' }); await turn();
  eq(got, ['dark', 'light'], 'uiState: a read without an answer changes nothing, and the next one is used');
  shown('hidden'); interval();
  eq(asked.length, 0, 'uiState: a hidden page does not read');
  shown();
  const early = asked.shift()!;
  const saving = saveDoneKeep(20); await turn();
  const put = asked.shift()!;
  early.answer({ theme: 'before' }); await turn();
  shown();
  eq([got.includes('before'), asked.length], [false, 0], 'uiState: a read from before the own change is not used, and none starts while it is on its way');
  put.answer({}); await saving;
  shown(); const around = asked.shift()!, quick = saveDoneKeep(10); await turn();
  asked.shift()!.answer({}); await quick; around.answer({ theme: 'before' }); await turn();
  eq(got.includes('before'), false, 'uiState: … nor one that was asked before the change and answered after it');
  shown(); const slow = asked.shift()!; shown(); asked.shift()!.answer({ theme: 'new' }); await turn();
  slow.answer({ theme: 'old' }); await turn();
  eq(got, ['dark', 'light', 'new'], 'uiState: an older answer after a newer one is not used');
  // The collected changes: sent together, one write at a time, and the next read is told
  // although the server's state looks the same as before.
  pushUiPatch({ theme: 'mine' }); pushUiPatch({ projectOrder: ['a'] });
  shown();
  eq(asked.length, 0, 'uiState: no read while a change waits to be sent');
  await until(() => asked.length > 0);
  const one = asked.shift()!;
  pushUiPatch({ theme: 'mine again' });
  await sleep(130);
  eq([one.method, one.body, asked.length], ['PUT', { patch: { theme: 'mine', projectOrder: ['a'] } }, 0], 'uiState: changes are sent together, and the next write waits for the one that is out');
  pushUiPatch({ theme: 'last' });
  one.answer({}); await turn();
  const two = asked.shift()!;
  eq([two?.body, asked.length], [{ patch: { theme: 'last' } }, 0], 'uiState: … and carries what was changed in the meantime');
  two.answer(null); await turn();
  shown(); asked.shift()!.answer({ theme: 'new' }); await turn();
  eq(got.slice(3), ['new'], 'uiState: after an own change the next read is told, also when the write failed and nothing is new');
  got.length = 3;
  const second: any[] = [], stopSecond = subscribeUiState(s => second.push(s.theme));
  shown();
  eq(asked.length, 1, 'uiState: one read for the whole tab, however many listen');
  asked.shift()!.answer({ theme: 'new' }); await turn();
  eq([second, got.length], [['new'], 3], 'uiState: … and a new listener gets the state, although the others have it');
  stopSecond();
  shown(); const last = asked.shift()!; stop(); last.answer({ theme: 'late' }); await turn();
  shown();
  eq([got.length, asked.length], [3, 0], 'uiState: nothing after the cleanup');
  let calls = 0;
  const off = onShown(() => { calls++; });
  const back = (persisted: boolean) => g.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
  shown('hidden'); back(false);
  eq(calls, 0, 'onShown: not when the page is hidden, nor at an ordinary load');
  shown(); back(true);
  eq(calls, 2, 'onShown: when it is shown, and when the browser takes it back from its memory');
  off(); shown(); back(true);
  eq(calls, 2, 'onShown: nothing after the cleanup');
  g.fetch = real;
  for (const [k, v] of Object.entries(had)) { if (v === undefined) delete g[k]; else g[k] = v; }
}

// Two tabs with a server between them, in random sequences: changes, hidden tabs, and a
// network that is quick, slow or fails. Afterwards each tab shows what the server has, and
// an own change that nobody else has touched never jumps back while it is saved. The time is
// not real.
{
  const SEQUENCES = Number(process.env.WAHSS_SEQUENCES || 300);
  const g = globalThis as any, names = ['document', 'window', 'fetch', 'setTimeout', 'setInterval', 'clearInterval'];
  const had = Object.fromEntries(names.map(k => [k, g[k]])), realNow = Date.now, turn = () => new Promise<void>(r => setImmediate(() => setImmediate(r)));
  let seed = 3, now = 1e12, order = 0, queue: { at: number; n: number; tab: any; run: () => void }[] = [], here: any = null;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647, pick = <T>(a: T[]): T => a[Math.floor(random() * a.length)];
  // Each event belongs to the tab that was in charge when it was planned.
  const enter = (tab: any) => { here = tab; g.document = tab.page; g.window = tab.window; };
  const after = (ms: number, run: () => void) => { queue.push({ at: now + ms, n: ++order, tab: here, run }); };
  const pass = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      queue.sort((a, b) => a.at - b.at || a.n - b.n);
      if (!queue.length || queue[0].at > end) break;
      const e = queue.shift()!; now = e.at; enter(e.tab); e.run(); await turn();
    }
    now = end;
  };
  let server: any = {}, network = 'quick', changes = 0;
  const wrong = new Map<string, string>();
  const tabs: any[] = [];
  for (const i of [0, 1]) { const file = `../src/lib/uiState.ts?settings=${i}`; tabs.push({ i, page: new EventTarget(), window: new EventTarget(), module: await import(file) }); }
  g.setTimeout = (f: () => void, ms = 0) => after(ms, f);
  g.setInterval = (f: () => void, ms: number) => { const e = { on: true }; const go = () => { if (e.on) { f(); after(ms, go); } }; after(ms, go); return e; };
  g.clearInterval = (e: any) => { e.on = false; };
  Date.now = () => now;
  g.fetch = (_url: string, o?: any) => new Promise((ok, no) => {
    const wait = () => (network === 'slow' ? 50 + random() * 1500 : 5 + random() * 20), lost = network === 'failing' && o?.method === 'PUT' && random() < 0.3;
    after(wait(), () => {
      if (!lost && o?.method === 'PUT') server = { ...server, ...JSON.parse(o.body).patch };
      const state = { ...server };
      after(wait(), () => (lost ? no(new Error('network')) : ok({ ok: true, json: async () => state })));
    });
  });
  try {
    for (let run = 0; run < SEQUENCES; run++) {
      network = ['quick', 'slow', 'failing'][run % 3];
      server = { theme: 'a', order: 'a' };
      const sequence: string[] = [network], others = [new Set<string>(), new Set<string>()];
      const show = (tab: any, state: string) => { enter(tab); tab.page.visibilityState = state; tab.page.dispatchEvent(new Event('visibilitychange')); };
      for (const tab of tabs) {
        Object.assign(tab, { shows: { ...server }, own: null }); tab.page.visibilityState = 'visible'; enter(tab);
        tab.stop = tab.module.subscribeUiState((s: any) => {
          tab.shows = { ...s };
          if (network !== 'failing' && tab.own && !others[1 - tab.i].has(tab.own.key) && s[tab.own.key] !== tab.own.value) wrong.set('an own change jumped back', sequence.join(' > '));
        });
      }
      for (let k = 0; k < 7; k++) {
        const tab = pick(tabs), op = pick(['change', 'change', 'change', 'hide', 'wait', 'wait']);
        if (op === 'change' && tab.page.visibilityState === 'visible') {
          const key = pick(['theme', 'order']), value = pick(['a', 'b', 'c']);
          enter(tab); tab.shows[key] = value; tab.own = { key, value }; tab.module.pushUiPatch({ [key]: value }); changes++;
          others[tab.i].add(key);
          sequence.push(`${tab.i} ${key}=${value}`);
        } else if (op === 'hide') { const to = tab.page.visibilityState === 'hidden' ? 'visible' : 'hidden'; show(tab, to); sequence.push(`${tab.i} ${to}`); }
        const ms = pick([10, 60, 150, 500, 2500]);
        await pass(ms); sequence.push(`${ms} ms`);
      }
      for (const tab of tabs) if (tab.page.visibilityState === 'hidden') show(tab, 'visible');
      await pass(14000);
      for (const tab of tabs) {
        if (JSON.stringify([tab.shows.theme, tab.shows.order]) !== JSON.stringify([server.theme, server.order])) wrong.set(`a tab is stuck (${network})`, `${sequence.join(' > ')}: ${tab.i} shows ${JSON.stringify(tab.shows)}, the server has ${JSON.stringify(server)}`);
        enter(tab); tab.stop();
      }
      await pass(5000); // what is still out
    }
  } finally { for (const k of names) { if (had[k] === undefined) delete g[k]; else g[k] = had[k]; } Date.now = realNow; }
  eq([...wrong], [], `uiState, random: every tab ends with what the server has, in ${SEQUENCES} sequences`);
  truthy(changes > SEQUENCES, `uiState, random: the sequences do change settings (${changes})`);
}

// ── theme.ts and the theme in the settings ──
{
  eq(THEME_OPTIONS.map(o => o.value), ['system', 'light', 'dark'], 'theme: the three choices, follow the system first');
  eq(normalizeTheme(undefined), 'system', 'theme: missing → follow the system');
  eq(normalizeTheme('dark'), 'dark', 'theme: dark is kept');
  eq(normalizeTheme('light'), 'light', 'theme: light is kept');
  eq(normalizeTheme('auto'), 'system', 'theme: unknown value → follow the system');
  eq(normalizeTheme(true), 'system', 'theme: wrong type → follow the system');

  // Every combination of the choice and the system.
  eq(resolveTheme('system', true), 'dark', 'resolveTheme: follow the system, dark system → dark');
  eq(resolveTheme('system', false), 'light', 'resolveTheme: follow the system, light system → light');
  eq(resolveTheme('light', true), 'light', 'resolveTheme: forced light wins over a dark system');
  eq(resolveTheme('light', false), 'light', 'resolveTheme: forced light, light system');
  eq(resolveTheme('dark', false), 'dark', 'resolveTheme: forced dark wins over a light system');
  eq(resolveTheme('dark', true), 'dark', 'resolveTheme: forced dark, dark system');
  eq(resolveTheme('broken', true), 'dark', 'resolveTheme: an unknown choice acts like follow the system');

  eq(settingsFromUiState({ theme: 'dark' }), { defaultAssigned: 'code', theme: 'dark', boardName: 'Wahssboard' }, 'settingsFromUiState: the theme is read from ui-state');
  eq([undefined, null, 7, '', '   ', ' Acme \n AB ', 'x'.repeat(50)].map(boardName => settingsFromUiState({ boardName }).boardName),
    ['Wahssboard', 'Wahssboard', 'Wahssboard', '', '', 'Acme AB', 'x'.repeat(40)], 'settingsFromUiState: the name in the header; empty is a choice');
  eq(settingsFromUiState({ theme: 'sepia', defaultAssigned: 'chat' }), { defaultAssigned: 'chat', theme: 'system', boardName: 'Wahssboard' },
    'settingsFromUiState: unknown theme → follow the system, other fields untouched');
  const m = new Map();
  const storage = { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
  writeCachedSettings(storage, { defaultAssigned: '', theme: 'light' });
  eq(m.get('wahss.settings'), '{"defaultAssigned":"","theme":"light","boardName":"Wahssboard"}', 'writeCachedSettings: the theme is stored in the cache');
  eq(readCachedSettings(storage), { defaultAssigned: '', theme: 'light', boardName: 'Wahssboard' }, 'readCachedSettings: the theme comes back from the cache');
  // index.html reads the key wahss.settings and the field theme before the first render, so
  // the form of the cache is a contract.
  eq(JSON.parse(m.get('wahss.settings')).theme, 'light', 'the cache has the field theme, which index.html reads');
}

// ── The row of columns (lib/columnRow.ts) ──
{
  const col = (id: string, custom = false) => ({ id, name: id, custom, cards: [] });
  const all = [col('discovery'), col('waiting'), col('later'), col('backlog'), col('doing'), col('own', true), col('review'), col('done')];
  const optionalIds = new Set(['discovery', 'waiting', 'later']);
  const row = (collapsed: string[], { listId = null, columns = all }: { listId?: string | null; columns?: typeof all } = {}) =>
    columnRow(columns, { collapsedIds: new Set(collapsed), optionalIds, listId }).map(i => `${i.kind}:${i.columns.map(c => c.id).join('+')}`);
  const open = (...ids: string[]) => ids.map(id => `column:${id}`);

  eq(all.filter(c => canCollapse(c, optionalIds)).map(c => c.id), ['discovery', 'waiting', 'later', 'backlog', 'own', 'review', 'done'], 'canCollapse: every column but Doing');
  eq(all.filter(c => columnActions(c, optionalIds).remove).map(c => c.id), ['discovery', 'waiting', 'later', 'own'], 'columnActions: Review and Done can be collapsed but never deleted');
  eq([...rightIds(all)], ['own', 'review', 'done'], 'rightIds: the columns after Doing');
  const placed = [col('first', true), col('backlog'), col('next', true), col('doing'), col('test', true), col('review'), col('prod', true), col('done')];
  eq([...rightIds(placed)], ['test', 'review', 'prod', 'done'], 'rightIds: an own column goes by its place');
  eq(row(['first', 'next', 'prod', 'done'], { columns: placed }), ['rail:first+next', ...open('backlog', 'doing', 'test', 'review'), 'rail:prod+done'], 'columnRow: own columns on both sides');

  eq(row([]), open(...all.map(c => c.id)), 'columnRow: nothing collapsed');
  eq(row(['done']), [...open('discovery', 'waiting', 'later', 'backlog', 'doing', 'own', 'review'), 'spine:done'], 'columnRow: Done goes last');
  eq(row(['review']), [...open('discovery', 'waiting', 'later', 'backlog', 'doing', 'own', 'done'), 'spine:review'], 'columnRow: Review goes last, after the open Done');
  eq(row(['done', 'own', 'review', 'waiting']), ['spine:waiting', ...open('discovery', 'later', 'backlog', 'doing'), 'rail:own+review+done'], 'columnRow: a strip on each side, in the order of the board');
  eq(row(['doing', 'no-such']), open(...all.map(c => c.id)), 'columnRow: Doing and an unknown id stay open');
  eq(row(['backlog', 'later']), ['rail:later+backlog', ...open('discovery', 'waiting', 'doing', 'own', 'review', 'done')], 'columnRow: Backlog goes to the left');
  eq(row(['own', 'done'], { columns: [col('own', true), col('done')] }), ['spine:own', 'spine:done'], 'columnRow: with nothing open the two sides are still two strips');
  for (const collapsed of [[], ['done', 'waiting'], ['review', 'done', 'own']]) {
    eq(row(collapsed, { listId: 'backlog' }), ['rail:discovery+waiting+later', 'list:backlog', 'rail:doing+own+review+done'], `columnRow: the list view does not follow what is collapsed (${collapsed.join(' ')})`);
  }
  eq(row([], { listId: 'discovery' }), ['rail:waiting+later', 'list:discovery', 'rail:backlog+doing+own+review+done'], 'columnRow: Discovery as a list');

  const show = (left: number, width: number) => scrollToShow({ left, right: left + width }, { left: 0, right: 390 }, 12);
  eq([show(12, 280), show(98, 280)], [0, 0], 'scrollToShow: in full view, nothing to scroll');
  eq([show(334, 280), show(99, 280)], [236, 1], 'scrollToShow: past the end, just far enough');
  eq([show(-100, 280), show(200, 500)], [-112, 188], 'scrollToShow: before the start, or wider than the row, from its start');

  eq([...hiddenOnBoard(all, new Set(['done', 'review', 'doing', 'backlog', 'own', 'later', 'no-such']), optionalIds)], ['own', 'later', 'no-such'],
    'hiddenOnBoard: only a column that can be hidden is, and an id that is not on the board is left alone');
}

// ── A drop placed again on a fresh board (lib/dropAgain.ts) ── A board is written as
// `backlog: A B | doing: X`. A name that starts with H is a heading.
{
  type Cols = { id: string; writable: boolean; cards: { id: string; isHeader: boolean; title: string }[] }[];
  const read = (text: string): Cols => text.split('|').map(part => {
    const [id, cards] = part.split(':');
    return { id: id.trim(), writable: id.trim() !== 'locked', cards: cards.trim().split(/\s+/).filter(Boolean).map(c => ({ id: c, isHeader: c.startsWith('H'), title: c })) };
  });
  const write = (columns: Cols | null) => columns && columns.map(c => `${c.id}: ${c.cards.map(k => k.id).join(' ')}`.trim()).join(' | ');
  const start = 'backlog: A B C D H1 S1 S2 H2 T1 | doing: X Y | review: | done: K1 K2';
  const row = (label: string, id: string, after: string, fresh: string, expected: string | null, before = start) =>
    eq(write(dropAgain(id, read(before), read(after), read(fresh))), expected, `dropAgain: ${label}`);

  const toDoing = 'backlog: B C D H1 S1 S2 H2 T1 | doing: X A Y | review: | done: K1 K2';
  row('another card has moved', 'A', toDoing, 'backlog: A C D H1 S1 S2 H2 T1 | doing: X Y | review: B | done: K1 K2',
    'backlog: C D H1 S1 S2 H2 T1 | doing: X A Y | review: B | done: K1 K2');
  row('a new card next to the neighbour, and one that is gone', 'A', toDoing, 'backlog: A N C H1 S1 S2 H2 T1 | doing: N2 X N3 Y | review: | done: K2',
    'backlog: N C H1 S1 S2 H2 T1 | doing: N2 X A N3 Y | review: | done: K2');
  row('the card above is gone, the one below is there', 'A', toDoing, 'backlog: A B C D H1 S1 S2 H2 T1 | doing: Y | review: X | done: K1 K2',
    'backlog: B C D H1 S1 S2 H2 T1 | doing: A Y | review: X | done: K1 K2');
  row('both neighbours are gone', 'A', toDoing, 'backlog: A B C D H1 S1 S2 H2 T1 | doing: Z | review: X Y | done: K1 K2', null);
  row('the neighbours have changed places', 'A', toDoing, 'backlog: A B C D H1 S1 S2 H2 T1 | doing: Y X | review: | done: K1 K2', null);
  row('last in the column, somebody else has put a card there', 'A', 'backlog: B C D H1 S1 S2 H2 T1 | doing: X Y A | review: | done: K1 K2',
    'backlog: A B C D H1 S1 S2 H2 T1 | doing: X Y N | review: | done: K1 K2', 'backlog: B C D H1 S1 S2 H2 T1 | doing: X Y A N | review: | done: K1 K2');
  row('last in the column, the last card is gone', 'A', 'backlog: B C D H1 S1 S2 H2 T1 | doing: X Y A | review: | done: K1 K2',
    'backlog: A B C D H1 S1 S2 H2 T1 | doing: X | review: Y | done: K1 K2', null);
  row('first in the column, somebody else has put a card there', 'A', 'backlog: B C D H1 S1 S2 H2 T1 | doing: X Y | review: | done: A K1 K2',
    'backlog: A C D H1 S1 S2 H2 T1 | doing: X Y | review: | done: B K1 K2', 'backlog: C D H1 S1 S2 H2 T1 | doing: X Y | review: | done: A B K1 K2');
  row('an empty column that has got a card', 'A', 'backlog: B C D H1 S1 S2 H2 T1 | doing: X Y | review: A | done: K1 K2',
    'backlog: A C D H1 S1 S2 H2 T1 | doing: X Y | review: B | done: K1 K2', 'backlog: C D H1 S1 S2 H2 T1 | doing: X Y | review: A B | done: K1 K2');
  row('a new heading above the neighbour', 'A', toDoing, 'backlog: A B C D H1 S1 S2 H2 T1 | doing: H9 X Y | review: | done: K1 K2', null);
  row('a new heading between, only the card below is left', 'A', toDoing, 'backlog: A B C D H1 S1 S2 H2 T1 | doing: H9 Y | review: X | done: K1 K2', null);

  row('a new heading above the neighbour, and the card below has moved', 'A', 'backlog: B | doing: W X A Y Z', 'backlog: A B | doing: Y W H9 X Z', null, 'backlog: A B | doing: W X Y Z');

  const down = 'backlog: B C D A H1 S1 S2 H2 T1 | doing: X Y | review: | done: K1 K2';
  row('within the column, another card has moved past both places', 'A', down, 'backlog: T1 A B C D H1 S1 S2 H2 | doing: X Y | review: | done: K1 K2',
    'backlog: T1 B C D A H1 S1 S2 H2 | doing: X Y | review: | done: K1 K2');
  row('the same card moved within the column', 'A', toDoing, 'backlog: B C A D H1 S1 S2 H2 T1 | doing: X Y | review: | done: K1 K2', null);
  row('it changed places with the next one, and either may have moved', 'A', toDoing, 'backlog: B A C D H1 S1 S2 H2 T1 | doing: X Y | review: | done: K1 K2', null);
  row('the same card moved to another column', 'A', toDoing, 'backlog: B C D H1 S1 S2 H2 T1 | doing: X Y | review: A | done: K1 K2', null);
  row('the same card moved to where it was dropped', 'A', toDoing, toDoing, null);
  row('the card is gone', 'A', toDoing, 'backlog: B C D H1 S1 S2 H2 T1 | doing: X Y | review: | done: K1 K2', null);
  row('the column is gone', 'A', toDoing, 'backlog: A B C D H1 S1 S2 H2 T1 | review: X Y | done: K1 K2', null);
  row('the column can no longer be written to', 'A', 'backlog: B | locked: X A', 'backlog: A B | locked: X', null, 'backlog: A B | locked: X');

  const section = 'backlog: A B C D H2 T1 | doing: X Y H1 S1 S2 | review: | done: K1 K2';
  row('section: another card has moved, and the order within it is new', 'H1', section, 'backlog: A C D H1 S2 S1 H2 T1 | doing: X Y | review: B | done: K1 K2',
    'backlog: A C D H2 T1 | doing: X Y H1 S2 S1 | review: B | done: K1 K2');
  row('section: it goes last also when there is a new card', 'H1', section, 'backlog: A B C D H1 S1 S2 H2 T1 | doing: X Y N | review: | done: K1 K2',
    'backlog: A B C D H2 T1 | doing: X Y N H1 S1 S2 | review: | done: K1 K2');
  row('section: an empty column that has got a card, which is not taken over', 'H1', 'backlog: A B C D H2 T1 | doing: X Y | review: H1 S1 S2 | done: K1 K2',
    'backlog: A B C D H1 S1 S2 H2 T1 | doing: Y | review: X | done: K1 K2', 'backlog: A B C D H2 T1 | doing: Y | review: X H1 S1 S2 | done: K1 K2');
  row('section: a card that has left it stays where it was put', 'H1', section, 'backlog: A B C D H1 S2 H2 T1 | doing: S1 X Y | review: | done: K1 K2',
    'backlog: A B C D H2 T1 | doing: S1 X Y H1 S2 | review: | done: K1 K2');
  row('section: a card that somebody has put in it', 'H1', section, 'backlog: A C D H1 S1 S2 B H2 T1 | doing: X Y | review: | done: K1 K2', null);
  row('section: the next heading is gone', 'H1', section, 'backlog: A B C D H1 S1 S2 T1 | doing: X Y | review: | done: K1 K2', null);
  row('section: moved within the column by somebody else', 'H1', section, 'backlog: A B C D H2 T1 H1 S1 S2 | doing: X Y | review: | done: K1 K2', null);
  const above = 'backlog: A B C D H2 T1 H1 S1 S2 H3 U1';
  row('section: before a heading, a new card last in the section above', 'H1', 'backlog: A B C D H2 T1 H1 S1 S2 H3 U1', 'backlog: A B C D H1 S1 S2 H2 T1 N H3 U1',
    'backlog: A B C D H2 T1 N H1 S1 S2 H3 U1', 'backlog: A B C D H1 S1 S2 H2 T1 H3 U1');
  row('section: the heading is gone', 'H1', above, 'backlog: A B C D S1 S2 H2 T1 H3 U1', null, 'backlog: A B C D H1 S1 S2 H2 T1 H3 U1');
  const asCard = read(start); asCard[0].cards[4].isHeader = false;
  eq(dropAgain('H1', read(start), read(section), asCard), null, 'dropAgain: section: the heading is a card now');

  // Whatever the others do, every card is there once, theirs are left where they were, and
  // the dragged one ends up next to a neighbour it was dropped beside.
  let seed = 7, landed = 0, refused = 0;
  const bad = new Set<string>();
  const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const shift = (columns: Cols, id: string) => {
    const next = columns.map(c => ({ ...c, cards: c.cards.filter(k => k.id !== id) }));
    const card = columns.flatMap(c => c.cards).find(k => k.id === id)!, col = next[rnd(next.length)];
    col.cards.splice(rnd(col.cards.length + 1), 0, card);
    return next;
  };
  const cards = ['A', 'B', 'C', 'D', 'S1', 'S2', 'T1', 'X', 'Y', 'K1', 'K2'];
  for (let i = 0; i < 5000; i++) {
    const before = read(start), id = cards[rnd(cards.length)], after = shift(before, id);
    let fresh = before;
    for (let n = 1 + rnd(3); n > 0; n--) { let other = id; while (other === id) other = cards[rnd(cards.length)]; fresh = shift(fresh, other); }
    const out = dropAgain(id, before, after, fresh);
    if (!out) { refused++; continue; }
    landed++;
    const rest = (columns: Cols) => write(columns.map(c => ({ ...c, cards: c.cards.filter(k => k.id !== id) })));
    if (rest(out) !== rest(fresh)) bad.add('the others were moved');
    if (out.flatMap(c => c.cards).length !== fresh.flatMap(c => c.cards).length) bad.add('a card is missing or there twice');
    const place = (columns: Cols) => { const col = columns.find(c => c.cards.some(k => k.id === id))!, at = col.cards.findIndex(k => k.id === id); return [col.id, col.cards[at - 1]?.id, col.cards[at + 1]?.id]; };
    const [col, over, under] = place(after), [col2, over2, under2] = place(out);
    if (col !== col2 || !(over === over2 || under === under2)) bad.add('not where it was dropped');
  }
  eq([...bad], [], 'dropAgain: random moves by others');
  truthy(landed > 2000 && refused > 100, `dropAgain: the random test both lands and refuses (${landed}, ${refused})`);
}

// ── A drop on an open Review or Done (lib/columnDrop.ts) ──
{
  const cards = [{ id: 'a', top: 100, bottom: 150 }, { id: 'b', top: 160, bottom: 210 }, { id: 'c', top: 220, bottom: 270 }];
  const box = { top: 50, bottom: 400 };
  const at = (y: number, held: DropPlace | null = null, active = 'x') => dropPlace(y, box, cards, active, held);
  const held = { before: null, below: 230, lowest: 260 };
  eq(dropPlace(300, box, [], 'x', null), { before: null }, 'dropPlace: an empty column');
  eq([at(80), at(300)], [{ before: null }, { before: null, below: 270, lowest: 300 }], 'dropPlace: above and below the cards it goes first');
  eq([at(120), at(260)], [null, null], 'dropPlace: on a card the card decides, also on the last one');
  eq([at(155), at(215)], [{ before: 'b' }, { before: 'c' }], 'dropPlace: between two cards it goes there');
  eq([at(155, null, 'b'), at(215, null, 'c')], [{ before: 'c' }, null], 'dropPlace: the dragged card is not a place of its own');
  eq([at(260, held), at(265, held), at(256, held)], [held, { ...held, lowest: 265 }, held], 'dropPlace: first is held although the last card is there now');
  eq([at(253, held), at(225, held)], [null, null], 'dropPlace: until the pointer moves up, or is above where the cards ended');
  eq([45, 405].map(y => dropPlace(y, box, [...cards, { id: 'd', top: 30, bottom: 48 }, { id: 'e', top: 390, bottom: 440 }], 'x', null)), [{ before: null }, { before: null }],
    'dropPlace: on the heading and the foot it goes first, whatever card is behind them');
}

// ── The column form (lib/columnForm.ts) ── The texts are compared with the language files,
// so no wording is written here.
{
  const columns = [
    { id: 'backlog', name: 'Backlog', custom: false, cards: [] },
    { id: 'c', name: 'C++', custom: true, cards: [{ id: 'k1' }, { id: 'h1', isHeader: true }] },
    { id: 'done', name: 'Done', custom: false, cards: [] },
    { id: 'later', name: 'Later', custom: false, cards: [] },
  ];
  const [backlog, own, , later] = columns;
  const optional = new Set(['discovery', 'waiting', 'later']);
  eq(columnActions(own, optional), { rename: true, remove: true }, 'columnActions: a custom column can be renamed and deleted');
  eq(columnActions(later, optional), { rename: false, remove: true }, 'columnActions: an optional built-in one can be deleted but not renamed');
  eq(columnActions(backlog, optional), { rename: false, remove: false }, 'columnActions: Backlog can neither be renamed nor deleted');
  eq(columnPlaces(columns).map(c => c.id), ['backlog', 'c', 'done'], 'columnPlaces: Later is always drawn before Backlog and is not a place');

  eq(columnPlaces([...columns, { id: 'x', name: 'X', custom: true }]).map(c => c.id), ['backlog', 'c', 'done'], 'columnPlaces: Done is the last step, so a column after it is not a place');
  eq(columnPlaces([backlog, own]).map(c => c.id), ['backlog', 'c'], 'columnPlaces: … and without Done every column is one');

  eq(columnNameProblem('  ', columns), t('columnForm.nameEmpty'), 'columnNameProblem: empty name');
  eq(columnNameProblem('Klar för test', columns), null, 'columnNameProblem: free name');
  eq(columnNameProblem('c#', columns), t('columnForm.nameTaken', { name: 'C++' }), 'columnNameProblem: the same id as another column → the name of that one');
  eq(columnNameProblem('Pausat', [...columns, { id: 'waiting', name: 'Waiting' }]), t('columnForm.nameTaken', { name: 'Waiting' }), 'columnNameProblem: an old name points at the built-in one');
  eq(columnNameProblem('Doing', columns), null, 'columnNameProblem: a built-in one that is not in the file can be added');
  eq(columnNameProblem('Doing', columns, own), t('columnForm.nameBuiltIn', { name: 'Doing' }), 'columnNameProblem: a custom one cannot get the name of a built-in one');
  eq(columnNameProblem('c', columns, own), null, 'columnNameProblem: a new name with the same id does not clash with itself');

  const add: ColumnOp = { action: 'add', name: 'New', before: null };
  const rename: ColumnOp = { action: 'rename', column: own, name: 'New' };
  const del: ColumnOp = { action: 'delete', column: own };
  const empty = columns.map(c => ({ ...c, cards: [] }));
  const without = columns.filter(c => c.id !== 'c');
  const error = (op: ColumnOp, status: number | undefined, body: any = {}, cols = columns) => columnErrorText(op, { status, body, message: 'server text' }, cols);
  eq(error(add, undefined), t('columnForm.noServer'), 'columnErrorText: no answer');
  eq(error(add, 423, { pause: {} }), t('columnForm.stillPaused'), 'columnErrorText: the pause never ended');
  eq(error(add, 409, { diskMtime: 1 }), t('columnForm.fileChanged'), 'columnErrorText: the file was changed');
  eq(error(rename, 409, { diskMtime: 1 }, without), t('columnForm.gone', { name: 'C++' }), 'columnErrorText: the file was changed and the column is gone → the column is gone');
  eq(error(del, 404, {}, without), t('columnForm.gone', { name: 'C++' }), 'columnErrorText: already deleted');
  eq(error(del, 409), tn('columnForm.hasCards', 1), 'columnErrorText: cards in the column, headings not counted');
  const headersOnly = columns.map(c => ({ ...c, cards: c.cards.filter(k => 'isHeader' in k) }));
  eq(error(del, 409, {}, headersOnly), tn('columnForm.hasHeaders', 1), 'columnErrorText: only a heading in the column → says heading, not cards');
  eq(error(del, 409, {}, empty), t('columnForm.hasText'), 'columnErrorText: no cards but 409 → text under the heading');
  eq(error({ ...add, name: 'c' } as ColumnOp, 409), t('columnForm.nameTaken', { name: 'C++' }), 'columnErrorText: the name was taken');
  eq(error({ ...add, name: '# x' } as ColumnOp, 400), t('columnForm.nameInvalid'), 'columnErrorText: invalid name');
  truthy(error(add, 500).includes('server text') && error(add, 500).startsWith(t('columnForm.failed')), 'columnErrorText: a server error has the server\'s text');

  // A write that waits for a pause can be cancelled, and a new name goes to the path of the
  // column.
  const realFetch = globalThis.fetch;
  const calls: { url: string; method: string; body: any }[] = [];
  let pause = true;
  globalThis.fetch = (async (url: any, o: any) => {
    o?.signal?.throwIfAborted();
    calls.push({ url: String(url), method: o.method, body: JSON.parse(o.body) });
    return new Response(JSON.stringify(pause ? { pause: { expiresAt: 1 } } : { mtime: 2, columns: [], column: { id: 'brand new' } }), { status: pause ? 423 : 200 });
  }) as any;
  __setPauseTimingForTest({ pollMs: 5 });
  const abort = new AbortController();
  const waiting = createColumn('ColumnTest', { name: 'New' }, { signal: abort.signal }).then(() => 'written', e => e.name);
  await new Promise(r => setTimeout(r, 30));
  abort.abort();
  pause = false;
  eq(await waiting, 'AbortError', 'createColumn: a cancelled wait does not write when the pause ends');
  calls.length = 0;
  await renameColumn('ColumnTest', 'klar-för-test', { name: 'New', mtime: 1 });
  eq(calls, [{ url: `api/columns/ColumnTest/${encodeURIComponent('klar-för-test')}`, method: 'PATCH', body: { name: 'New', mtime: 1 } }], 'renameColumn: PATCH to the id of the column');
  globalThis.fetch = realFetch;
}

// ── withUnknownOption: the card's value is always one of the options ──
{
  const bug = withUnknownOption(typeOptions(), 'Bug');
  eq(bug.map(o => o.value), ['story', 'task', 'Bug', 'discuss', 'design'], 'withUnknownOption: `Bug` chooses the bug option, with the file\'s spelling');
  eq(bug[2], { value: 'Bug', label: t('type.bug') }, 'withUnknownOption: … with the usual label, and it can be chosen');
  eq(withUnknownOption(typeOptions(), 'bug'), typeOptions(), 'withUnknownOption: an exact match changes nothing');
  eq(withUnknownOption(typeOptions(), ''), typeOptions(), 'withUnknownOption: no value changes nothing');
  eq(withUnknownOption(typeOptions(), 'fix')[5], { value: 'fix', label: t('panel.unknownValue', { value: 'fix' }), disabled: true }, 'withUnknownOption: an unknown value is shown as unknown');
}

// ── cardEdits.ts: the changes in the card panel ── The answers are written out per row,
// not worked out from the module: every field × what was done in the panel × what happened
// in the file.
{
  const K0: Record<string, string> = { title: 'T', description: 'd', priority: 'hög', type: 'bug', assigned: 'code', size: 'M', planned: '2026-11-11' };
  eq([...EDIT_FIELDS], ['title', 'description', 'markdown', 'priority', 'type', 'assigned', 'size', 'planned'], 'EDIT_FIELDS: the fields the panel can change, the text in its two forms');
  for (const f of EDIT_FIELDS) {
    // The whole text (`markdown`) is tried on a Markdown card, the other fields on a card
    // with its text on one line.
    const K: Record<string, string> = f === 'markdown' ? { ...K0, description: 'line 1<br>line 2', markdown: 'line 1\nline 2' } : K0;
    const g = EDIT_FIELDS.find(x => x !== f)!;      // ANOTHER field
    const MINE = `${K[f]}!`;
    const panels: Record<string, Edits> = {
      unchanged: {},
      changed: setField({}, K, f, MINE),
      undone: setField(setField({}, K, f, MINE), K, f, K[f]),
    };
    const files: Record<string, Record<string, string> | null> = {
      untouched: K,
      sameField: { ...K, [f]: 'theirs' },
      otherField: { ...K, [g]: 'theirs' },
      sameValue: { ...K, [f]: MINE },
      gone: null,
    };
    // [shown in the field, unsaved fields, clashing fields]
    const expected: Record<string, Record<string, [string, string[], string[]]>> = {
      unchanged: { untouched: [K[f], [], []], sameField: ['theirs', [], []], otherField: [K[f], [], []], sameValue: [MINE, [], []], gone: ['', [], []] },
      changed: { untouched: [MINE, [f], []], sameField: [MINE, [f], [f]], otherField: [MINE, [f], []], sameValue: [MINE, [], []], gone: [MINE, [f], [f]] },
      undone: { untouched: [K[f], [], []], sameField: ['theirs', [], []], otherField: [K[f], [], []], sameValue: [MINE, [], []], gone: ['', [], []] },
    };
    for (const [p, edits] of Object.entries(panels)) for (const [fl, card] of Object.entries(files)) {
      eq([shown(card, edits)[f], Object.keys(unsaved(edits, card)), clashes(edits, card)], expected[p][fl], `cardEdits ${f}: panel ${p}, file ${fl}`);
    }
    eq(panels.undone, {}, `cardEdits ${f}: a change that is undone is not stored`);
    eq(panels.changed, { [f]: { from: K[f], value: MINE } }, `cardEdits ${f}: the first change has the file's value as its starting value`);
    eq(shown(files.otherField, panels.changed)[g], 'theirs', `cardEdits ${f}: the untouched field ${g} follows the file`);
    eq(setField(panels.changed, files.sameField, f, `${MINE}!`)[f].from, K[f], `cardEdits ${f}: the starting value stays when the user writes on, also when the file has changed`);
    // The two buttons of the banner, in a clash with another field changed too.
    const two = setField(panels.changed, K, g, 'my second');
    const clash = { ...K, [f]: 'theirs' };
    eq(clashes(two, clash), [f], `cardEdits ${f}: only the field that both changed clashes`);
    eq(clashes(keepMine(two, clash), clash), [], `cardEdits ${f}: Keep mine solves the clash`);
    eq(Object.keys(unsaved(keepMine(two, clash), clash)).sort(), [f, g].sort(), `cardEdits ${f}: Keep mine keeps both changes`);
    eq(keepMine(two, clash)[f], { from: 'theirs', value: MINE }, `cardEdits ${f}: Keep mine starts from what the file showed`);
    eq(clashes(keepMine(two, clash), { ...K, [f]: 'theirs again' }), [f], `cardEdits ${f}: if the field changes again after Keep mine it is a new clash`);
    eq(takeTheirs(two, clash), { [g]: { from: K[g], value: 'my second' } }, `cardEdits ${f}: the other button only drops the clashing field`);
    // An unknown starting value (an older draft) is always a clash, also with an untouched
    // file.
    eq(clashes({ [f]: { from: null, value: MINE } }, K), [f], `cardEdits ${f}: an unknown starting value is a clash`);
    eq(setField({ [f]: { from: null, value: MINE } }, K, f, K[f]), { [f]: { from: null, value: K[f] } }, `cardEdits ${f}: an unknown starting value cannot be undone away`);
    // The user's own save is settled.
    const sent = panels.changed;
    const normalized = { ...K, [f]: `${MINE}~` };          // the server normalized it
    eq(afterSave(sent, sent, normalized), {}, `afterSave ${f}: landed, the form has the sent value → the field is dropped`);
    eq(afterSave({}, sent, normalized), {}, `afterSave ${f}: landed in a panel without the change → nothing is added`);
    eq(afterSave({ [f]: { from: K[f], value: 'more' } }, sent, normalized), { [f]: { from: `${MINE}~`, value: 'more' } },
      `afterSave ${f}: landed, the user has written more → the starting value is what landed`);
    eq(afterSave({ [f]: { from: MINE, value: 'more' } }, sent, normalized), { [f]: { from: `${MINE}~`, value: 'more' } },
      `afterSave ${f}: landed, written more in a reopened panel (on top of the waiting value)`);
    eq(afterSave({ [f]: { from: 'third', value: 'more' } }, sent, normalized), { [f]: { from: 'third', value: 'more' } },
      `afterSave ${f}: landed, but the change starts from something else → the starting value is not touched`);
    eq(afterSave({}, sent, false), sent, `afterSave ${f}: failed → the field is an unsaved change again, with its starting value`);
    eq(afterSave({ [f]: { from: MINE, value: 'more' } }, sent, false), { [f]: { from: K[f], value: 'more' } },
      `afterSave ${f}: failed, written more on top of the waiting value → the starting value is back`);
    eq(afterSave({ [f]: { from: K[f], value: 'more' } }, sent, false), { [f]: { from: K[f], value: 'more' } },
      `afterSave ${f}: failed, written more from the starting value → untouched`);
    eq(afterSave({ [g]: { from: K[g], value: 'x' } }, sent, normalized), { [g]: { from: K[g], value: 'x' } }, `afterSave ${f}: the change of another field is not touched`);
  }
  // The field waits in a save (`pending`). The card then shows the waiting value, and the
  // original one is a change like any other.
  {
    const S = { ...K0, title: 'waiting' };                       // the card with the waiting value applied
    const waiting: Edits = { title: { from: 'T', value: 'waiting' } };
    eq(setField(waiting, S, 'title', 'T', waiting), { title: { from: 'waiting', value: 'T' } }, 'setField: back to the original value while the field waits is a change, on top of the waiting one');
    eq(setField({}, S, 'title', 'T', waiting), { title: { from: 'waiting', value: 'T' } }, 'setField: the same in a reopened panel');
    eq(setField(waiting, S, 'title', 'longer', waiting), { title: { from: 'waiting', value: 'longer' } }, 'setField: writes more while the field waits: starts from the waiting value, no clash with the user\'s own save');
    eq(setField({ title: { from: 'waiting', value: 'longer' } }, S, 'title', 'waiting', waiting), {}, 'setField: back to the waiting value counts as undone, it is on its way');
    eq(setField({ title: { from: null, value: 'x' } }, S, 'title', 'y', waiting), { title: { from: null, value: 'y' } }, 'setField: an unknown starting value stays also when the field waits');
    eq(setField({ type: { from: 'bug', value: 'task' } }, S, 'type', 'bug', waiting), {}, 'setField: a field that does not wait is undone as usual');
    eq(afterSave({ title: { from: 'waiting', value: 'T' } }, waiting, { ...K0, title: 'waiting~' }), { title: { from: 'waiting~', value: 'T' } }, 'afterSave: landed, the value written back is an unsaved change of what landed');
    eq(afterSave({ title: { from: 'waiting', value: 'T' } }, waiting, false), {}, 'afterSave: failed, the value written back is the one from before the save, so there is no change');
  }
  // The card is gone from the file: an emptied field, and one that was empty, is unsaved
  // and clashes too.
  eq([Object.keys(unsaved({ title: { from: 'T', value: '' } }, null)), clashes({ planned: { from: '', value: 'x' } }, null)], [['title'], ['planned']], 'cardEdits: the card is gone, every change is unsaved and clashes');
  eq(toUpdates({ title: { from: 'a', value: '' }, description: { from: 'a', value: '' }, priority: { from: 'hög', value: '' }, type: { from: '', value: 'bug' }, assigned: { from: 'code', value: '' }, planned: { from: 'x', value: '' } }),
    { title: '', description: '', priority: null, type: 'bug', assigned: null, planned: null }, 'toUpdates: title and text as they are, empty choices and dates as null');
  eq(shown({ title: 'T', added: '2026-11-01' }, {}), { title: 'T', description: '', markdown: '', priority: '', type: '', assigned: '', size: '', planned: '' }, 'shown: fields missing on the card are empty, and only the fields of the panel');
}

// ── caret.ts: the caret when the editor's text is rewritten under it ── Counted in
// characters of the plain text.
{
  eq(caretAfterRewrite('abc def', 'abc def ghi', 3), 3, 'caret: the text before is the same → the same place');
  eq(caretAfterRewrite('abc def', 'abc DEF', 7), 7, 'caret: was last, the text before changed → is last');
  eq(caretAfterRewrite('abc def', 'XYZ abc def', 3), 7, 'caret: the text before changed, the text after the same → counted from the end');
  eq(caretAfterRewrite('Text f1.', 'THE LONG AGENT TEXT', 8), 19, 'caret: was last and the whole text was replaced → last (not first)');
  eq(caretAfterRewrite('abc def', 'all unlike', 3), 10, 'caret: neither before nor after is the same → last');
  eq(caretAfterRewrite('abc', 'xyz', 0), 0, 'caret: was first → is first');
  eq(caretAfterRewrite('aXa', 'aXXa', 1), 1, 'caret: both before and after are the same → the place before wins');
  eq(caretAfterRewrite('abc', 'ab', 3), 2, 'caret: last in a text that got shorter → last');
  eq(caretAfterRewrite('', 'new text', 0), 0, 'caret: an empty text that is filled → first');
}

// ── drafts.ts: the draft has the starting values ──
{
  const store = installStorage();
  const THE_CARD = { title: 'T', description: 'd', priority: 'high', type: 'bug', assigned: 'code', size: 'M', planned: '' };
  const changes: Edits = { title: { from: 'T', value: 'Mine' }, planned: { from: '', value: '2026-12-24' } };
  saveDraft('u1', THE_CARD, changes, 111);
  const stored = JSON.parse(store.get('wahss-draft:u1'));
  eq(stored, { savedAt: 111, title: 'Mine', description: 'd', priority: 'high', type: 'bug', assigned: 'code', size: 'M', planned: '2026-12-24', from: { title: 'T', planned: '' } },
    'saveDraft: the same flat fields (all seven, for a tab with older code) plus the starting values');
  eq(draftEdits(readDraft('u1'), THE_CARD), changes, 'draftEdits: a draft with starting values gives back exactly the changes');
  eq(draftEdits(readDraft('u1'), { ...THE_CARD, description: 'by the agent' }), changes, 'draftEdits: a field the draft did not change is no change, although the file has changed');
  eq(unsaved(draftEdits(readDraft('u1'), { ...THE_CARD, title: 'Mine' }), { ...THE_CARD, title: 'Mine' }), { planned: changes.planned }, 'draftEdits + unsaved: a field that already is in the file is not offered');
  // An older draft: flat fields, no `from`.
  const older = { savedAt: 5, title: 'Mine', description: 'd', priority: 'high', type: 'bug', assigned: 'code', size: 'M', planned: '' };
  eq(draftEdits(older, THE_CARD), { title: { from: null, value: 'Mine' } }, 'draftEdits: old draft: the field that differs, with an unknown starting value');
  eq(draftEdits(older, { ...THE_CARD, description: 'by the agent' }), { title: { from: null, value: 'Mine' }, description: { from: null, value: 'd' } },
    'draftEdits: old draft with a changed file: the old value counts too, but as a clash (nothing is written until the user has chosen)');
  eq(clashes(draftEdits(older, { ...THE_CARD, description: 'by the agent' }), { ...THE_CARD, description: 'by the agent' }), ['title', 'description'], 'draftEdits: an old draft clashes in every field it has');
  eq(draftEdits({ savedAt: 1, title: 'T', description: 'd' }, THE_CARD), {}, 'draftEdits: a field the draft does not have at all (a draft older than the field) is no change');
  eq(draftEdits({ savedAt: 1, title: 'X', size: 'XL' }, THE_CARD), { title: { from: null, value: 'X' } }, 'draftEdits: in an old draft the size is no change, since the panel could not change it then');
  eq([draftEdits(null, THE_CARD), draftEdits({ title: 7, from: 'broken' }, THE_CARD)], [{}, {}], 'draftEdits: no draft or a broken one gives no changes');
  eq(draftEdits({ title: 'X', from: { title: 5 } }, THE_CARD), { title: { from: null, value: 'X' } }, 'draftEdits: a starting value that is not a string is unknown');
  // dropLanded: only fields whose value is what landed.
  saveDraft('u2', THE_CARD, { title: { from: 'T', value: 'Mine' }, description: { from: 'd', value: '<b>bold</b>' } }, 222);
  dropLanded('u2', { description: { from: 'd', value: '<b>bold</b>' } }, { ...THE_CARD, description: '<strong>bold</strong>' });
  eq(JSON.parse(store.get('wahss-draft:u2')), { savedAt: 222, title: 'Mine', description: '<strong>bold</strong>', priority: 'high', type: 'bug', assigned: 'code', size: 'M', planned: '', from: { title: 'T' } },
    'dropLanded: the landed field is removed, the other stays with its starting value and its time');
  dropLanded('u2', { title: { from: 'T', value: 'Another text' } }, { ...THE_CARD, title: 'Another text' });
  eq(draftEdits(readDraft('u2'), THE_CARD), { title: { from: 'Another text', value: 'Mine' } }, 'dropLanded: a field with ANOTHER text than the one that landed stays, and now starts from what landed');
  dropLanded('u2', { title: { from: 'Another text', value: 'Mine' } }, { ...THE_CARD, title: 'Mine' });
  eq(store.has('wahss-draft:u2'), false, 'dropLanded: the last field landed → the draft is removed');
  store.set('wahss-draft:u3', JSON.stringify({ ...older, description: '<b>x</b>' }));
  dropLanded('u3', { description: { from: 'd', value: '<b>x</b>' } }, { ...THE_CARD, description: '<strong>x</strong>' });
  eq(draftEdits(readDraft('u3'), THE_CARD), { title: { from: null, value: 'Mine' } }, 'dropLanded: old draft: the landed field is removed, the rest stays');
  dropLanded('does-not-exist', { title: { from: 'a', value: 'b' } }, THE_CARD);
  eq(store.has('wahss-draft:does-not-exist'), false, 'dropLanded: without a draft nothing is written');
  // persistDraft: what is offered, what waits and what is unsaved. The later wins per
  // field.
  const offered: Edits = { title: { from: 'T', value: 'offered title' }, type: { from: 'bug', value: 'task' } };
  const waiting: Edits = { title: { from: 'T', value: 'waiting title' }, planned: { from: '', value: '2026-01-01' } };
  const inPanel: Edits = { planned: { from: '2026-01-01', value: '2026-02-02' }, assigned: { from: 'code', value: 'code' } };
  persistDraft('p1', THE_CARD, { offer: offered, pending: waiting, edits: inPanel });
  eq(draftEdits(readDraft('p1'), THE_CARD), { title: waiting.title, type: offered.type, planned: inPanel.planned },
    'persistDraft: offered + waiting + unsaved, the later wins; a change that already is in the card is not written');
  persistDraft('p1', THE_CARD, { offer: null, pending: {}, edits: { assigned: { from: 'code', value: 'code' } } });
  eq(store.has('wahss-draft:p1'), false, 'persistDraft: nothing offered, waiting or unsaved → the draft is removed');
  persistDraft('p1', THE_CARD, { offer: offered, pending: {}, edits: {} });
  eq(draftEdits(readDraft('p1'), THE_CARD), offered, 'persistDraft: an offered draft that the user has not decided about stays');

  // Two tabs with the same card: `known` is the draft that the panel knows of (its time). A
  // panel without text of its own leaves a draft from another tab alone.
  const nothing = { offer: null, pending: {}, edits: {} };
  const myText: Edits = { title: { from: 'T', value: 'tab one' } };
  removeDraft('f');
  saveDraft('f', THE_CARD, myText, 500);                    // tab 1 writes
  eq(persistDraft('f', THE_CARD, { ...nothing, known: null }), null, 'two tabs: the untouched panel knows of no draft');
  eq(draftEdits(readDraft('f'), THE_CARD), myText, 'two tabs: an untouched panel that closes does not remove the other tab\'s draft');
  // Tab 2 is opened later: it offers the draft from 500, and tab 1 writes more.
  saveDraft('f', THE_CARD, { title: { from: 'T', value: 'tab one, longer' } }, 600);
  eq(persistDraft('f', THE_CARD, { ...nothing, offer: myText, known: 500 }), 500, 'two tabs: an offered, untouched draft is not the panel\'s own text');
  eq(readDraft('f')!.title, 'tab one, longer', 'two tabs: the newer draft is not overwritten by the offered one');
  eq(persistDraft('f', THE_CARD, { ...nothing, offer: myText, known: 600 }), 600, 'two tabs: an offered draft is rewritten without a new time, so the other tab recognizes its own');
  eq(persistDraft('f', THE_CARD, { ...nothing, known: 600 }), null, 'two tabs: a draft the panel knows is removed as usual');
  eq(readDraft('f'), null, 'two tabs: … and is gone');
  saveDraft('f', THE_CARD, myText, 700);
  const next = persistDraft('f', THE_CARD, { ...nothing, edits: myText, known: 700 });
  eq([next !== 700, readDraft('f')!.savedAt === next], [true, true], 'two tabs: text of its own gives the draft a new time, so that an untouched tab does not take it for its own');
  removeDraft('f');
  const time = persistDraft('f', THE_CARD, { ...nothing, edits: myText, known: null });
  eq([typeof time, readDraft('f')!.savedAt === time, readDraft('f')!.title], ['number', true, 'tab one'], 'two tabs: text of its own is written, and the panel gets the draft\'s time back');
  removeDraft('f');
}

// Two projects with a card of the same id, and what was stored before the project was in the
// key.
{
  const store = installStorage();
  const C = { title: 'T' }, [here, there] = [cardKey('Alfa', '2026-08-08:one'), cardKey('Bravo: b', '2026-08-08:one')];
  saveDraft(here, C, { title: { from: 'T', value: 'mine' } });
  updateRows(here, x => write(x, 'comment:new', 'unsent'));
  eq([readDraft(here)?.title, readDraft(there), getRows(here)['comment:new']?.text, getRows(there)], ['mine', null, 'unsent', {}], 'same id in two projects: draft and row fields stay in their project');
  store.clear();
  store.set('wahss-draft:2026-08-08:one', '{"savedAt":1,"title":"old","from":{"title":"T"}}');
  store.set('wahss-rows:2026-08-08:one', '{"comment:new":{"slot":"comment:new","text":"old row"}}');
  eq([readDraft(there)?.title, getRows(there)['comment:new']?.text], ['old', 'old row'], 'an old key is read by the project that asks first');
  eq([readDraft(here), getRows(here), [...store.keys()].sort()], [null, {}, [`wahss-draft:${there}`, `wahss-rows:${there}`]], '… once: it is moved, not copied');
  store.set('wahss-draft:2026-08-08:one', '{"title":"older"}');
  eq(readDraft(there)?.title, 'old', '… and never replaces what is stored with the project');
}

// ── newCardDrafts.ts: every new card has a draft of its own ──
{
  const store = installStorage(), realNow = Date.now;
  let clock = 1e12;
  Date.now = () => (clock += 1);                // two drafts never have the same time
  const blank = { assigned: 'code' };
  const say = (value: string): Edits => ({ title: { from: '', value } });
  const offer = (project = 'Alfa') => openNewCard(project, blank).offered?.edits.title?.value ?? null;
  const a = openNewCard('Alfa', blank);
  eq([a.offered, store.size], [null, 0], 'new card: nothing to offer, and nothing is stored before something is written');
  a.write(say('A'));
  eq([offer(), offer('Bravo')], ['A', null], 'new card: the draft is offered, only in the same project');

  const b = openNewCard('Alfa', blank);
  b.write(say('B'));
  b.sent();
  eq([offer(), store.size], ['A', 2], 'new card: the banner was ignored and another card waits to be written: the first draft is there, and the waiting one is not offered');
  b.landed();
  b.write(say('B'));
  eq([offer(), store.size], ['A', 1], 'new card: … the other card landed and took only its own draft with it');

  const c = openNewCard('Alfa', blank);
  c.write(say('C'));
  c.sent();
  c.failed();
  eq(offer(), 'C', 'new card: the write failed → the text is offered');
  removeDraft(c.storageKey.slice('wahss-draft:'.length));

  const d = openNewCard('Alfa', blank);
  eq([d.restore({}).title.value, offer(), store.size], ['A', 'A', 1], 'new card: Restore moves the text to the draft of the new card');
  a.write(say('A'));
  eq(store.size, 2, 'new card: … and the card it came from can write its own again');
  store.clear();

  const e = openNewCard('Alfa', blank);
  e.write(say('E'));
  const f = openNewCard('Alfa', blank);
  e.write(say('E, more'));
  store.set(e.storageKey, JSON.stringify({ ...JSON.parse(store.get(e.storageKey)), savedAt: 1 }));
  f.discardOffered();
  eq(offer(), 'E, more', 'new card: Discard leaves a draft that has got a later text since it was offered');
  const g = openNewCard('Alfa', blank);
  g.discardOffered();
  eq(store.size, 0, 'new card: Discard removes the draft that was offered');

  const h = openNewCard('Alfa', blank);
  h.write(say('H'));
  const i = openNewCard('Alfa', blank);
  i.write(say('I'));
  i.restore(say('I'));
  const texts = [...store.values()].map(v => JSON.parse(v).title).sort();
  eq(texts, ['H', 'I'], 'new card: Restore over a text that has just been written keeps that text as a draft');
  store.clear();

  for (let n = 0; n < MAX_NEW_CARDS + 3; n++) {
    openNewCard('Alfa', blank).write(say(`n${n}`));
    for (const [k, v] of store) if (JSON.parse(v).title === `n${n}`) store.set(k, JSON.stringify({ ...JSON.parse(v), savedAt: 1000 + n }));
  }
  const left = [...store.values()].map(v => JSON.parse(v).title);
  eq([left.length, left.includes('n2'), left.includes('n3')], [MAX_NEW_CARDS, false, true], 'new card: the oldest drafts are dropped when there are too many');

  const told: (string | null)[] = [];
  const off = subscribeFailures(() => told.push(failureIn('Alfa')));
  setFailure('Alfa', 'disk full'); setFailure('Alfa', null); off(); setFailure('Bravo', 'x');
  eq([told, failureIn('Bravo'), failureIn('Alfa')], [['disk full', null], 'x', null], 'new card: a write that failed with the panel closed is told in its project');
  setFailure('Bravo', null);
  Date.now = realNow;
}

// Random sequences with two tabs, each with its own copy of the module, on one storage. The
// panel is the model: a form on top of an offered draft. Text that the user has written and
// neither saved nor thrown away is always in the storage, also when both tabs reload.
{
  const SEQUENCES = 3000, blank = { assigned: 'code' };
  type Module = typeof import('../src/lib/newCardDrafts.ts');
  let seed = 7, loads = 0, saves = 0, restores = 0;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pick = <T>(a: T[]): T => a[Math.floor(random() * a.length)];
  // Reloading a tab forgets what is in memory. The module is loaded once per tab, so a
  // reload takes one from a pool that has nothing waiting.
  const pool: Module[] = [];
  for (let n = 0; n < 40; n++) { const file = `../src/lib/newCardDrafts.ts?tab=${n}`; pool.push(await import(file)); }
  const violations = new Map<string, string>();
  const realNow = Date.now;
  let clock = 1e12;
  Date.now = () => (clock += 1);
  for (let run = 0; run < SEQUENCES; run++) {
    const store = installStorage();
    type Card = ReturnType<Module['openNewCard']>;
    type Tab = { module: Module; project: string; open: { card: Card; edits: Edits; offered: Edits | null; sent: boolean } | null; onWay: { card: Card; edits: Edits; form: Tab['open'] }[] };
    const free = [...pool];
    const load = (): Module => { loads++; return free.splice(Math.floor(random() * free.length), 1)[0]; };
    const tabs: Tab[] = [0, 1].map(() => ({ module: load(), project: 'Alfa', open: null, onWay: [] }));
    const kept = new Set<string>(), sequence: string[] = [];
    let n = 0;
    const texts = (e: Edits | null) => Object.values(e ?? {}).map(x => x.value);
    const forget = (e: Edits | null) => { for (const x of texts(e)) kept.delete(x); };
    const leave = (t: Tab) => { t.open?.card.write(t.open.edits); t.open = null; };
    // The browser tells the other tab when an item is removed.
    const removed = (t: Tab, act: () => void) => {
      const before = new Set(store.keys());
      act();
      const o = tabs[1 - tabs.indexOf(t)].open;
      if (o && before.has(o.card.storageKey) && !store.has(o.card.storageKey)) o.card.write(o.edits);
    };
    const settle = (t: Tab, ok: boolean) => {
      const w = t.onWay.shift();
      if (!w) return;
      if (ok) { saves++; removed(t, () => w.card.landed()); forget(w.edits); if (t.open === w.form) t.open = null; }
      else { w.card.failed(); if (w.form) w.form.sent = false; }
    };
    const ops: Record<string, (t: Tab) => void> = {
      open: t => { if (!t.open) { const card = t.module.openNewCard(t.project, blank); t.open = { card, edits: {}, offered: card.offered?.edits ?? null, sent: false }; } },
      write: t => {
        if (!t.open || t.open.sent) return;
        const f = pick(['title', 'description']), value = `u${++n}`;
        if (t.open.edits[f]) kept.delete(t.open.edits[f].value);
        t.open.edits = { ...t.open.edits, [f]: { from: '', value } };
        kept.add(value);
        t.open.card.write(t.open.edits);
      },
      project: t => { leave(t); t.project = t.project === 'Alfa' ? 'Bravo' : 'Alfa'; },
      save: t => { const o = t.open; if (!o || o.sent || !Object.keys(o.edits).length) return; o.card.write(o.edits); o.card.sent(); o.sent = true; t.onWay.push({ card: o.card, edits: o.edits, form: o }); },
      land: t => settle(t, true),
      fail: t => settle(t, false),
      reload: t => { t.open = null; t.onWay = []; t.module = load(); },
      restore: t => { const o = t.open; if (!o?.offered || o.sent) return; restores++; removed(t, () => { o.edits = o.card.restore(o.edits); }); o.offered = null; },
      discard: t => { const o = t.open; if (!o?.offered || o.sent) return; removed(t, () => o.card.discardOffered()); forget(o.offered); o.offered = null; },
      // Closing asks, and yes throws away what is in the form, not the offered draft. While
      // the card waits to be written nothing is asked.
      close: t => { const o = t.open; if (!o) return; if (!o.sent) { forget(o.edits); o.edits = {}; } leave(t); },
    };
    for (let k = 0; k < 40; k++) {
      const t = pick(tabs), op = pick(['open', 'open', 'open', 'open', 'restore', 'restore', 'restore', 'write', 'write', 'write', 'write', 'save', 'save', 'save', 'land', 'land', 'land', 'fail', 'project', 'reload', 'discard', 'close']);
      sequence.push(`${tabs.indexOf(t)}:${op}`);
      ops[op](t);
      const stored = [...store.values()].map(v => JSON.parse(v));
      for (const text of kept) if (!stored.some(d => d.title === text || d.description === text)) { violations.set('text that was neither saved nor thrown away is gone', `${run}: ${sequence.join(' > ')}`); kept.delete(text); }
    }
    for (const t of tabs) while (t.onWay.length) settle(t, false);
  }
  Date.now = realNow;
  eq([...violations], [], `new cards, random: no text is lost in ${SEQUENCES} sequences`);
  truthy(saves > SEQUENCES / 5 && restores > SEQUENCES / 10 && loads > SEQUENCES * 2, `new cards, random: the sequences do save, restore and reload (${saves}, ${restores}, ${loads})`);
}

// ── pendingSaves: the save has the changes, and starting values move in the queue ──
{
  installIo();
  const s1: Edits = { title: { from: 'T', value: 'One' } };
  const s2: Edits = { title: { from: 'One', value: 'Two' }, description: { from: 'd', value: 'mine' } };
  const t1 = pendingSaves.begin('P', 'k', { updates: { title: 'One' }, sent: s1 });
  const t2 = pendingSaves.begin('P', 'k', { updates: { title: 'Two', description: 'mine' }, sent: s2 });
  const t3 = pendingSaves.begin('P', 'other', { updates: { title: 'Two' }, sent: { title: { from: 'One', value: 'Two' } } });
  eq(pendingSaves.pendingEdits('P', 'k'), { title: s2.title, description: s2.description }, 'pendingEdits: the card\'s waiting changes, the later wins per field');
  eq(pendingSaves.pendingEdits('Q', 'k'), {}, 'pendingEdits: another project has none');
  const landed: any[] = [];
  const off = pendingSaves.onSettled(ev => landed.push(ev));
  pendingSaves.settle(t1, true, { id: 'k', title: 'One~' });
  off();
  eq(landed[0].sent, s1, 'settle(ok): the listeners get the changes with their starting values');
  eq(pendingSaves.sentOf(t2), { title: { from: 'One~', value: 'Two' }, description: { from: 'd', value: 'mine' } },
    'settle(ok): a later save of the same card now starts from what landed; another field is not touched');
  eq(pendingSaves.sentOf(t3), { title: { from: 'One', value: 'Two' } }, 'settle(ok): the save of another card is not touched');
  eq(s2.title.from, 'One', 'begin: the save has its own copy, the caller\'s changes are not touched when the starting values move');
  eq(pendingSaves.sentOf(t1), null, 'sentOf: a settled save is no longer there');
  pendingSaves.__resetForTest();

  // If the older one fails the later one gets its starting value, and the field is not
  // given to the panel, since the later save carries it.
  const u1 = pendingSaves.begin('P', 'k', { updates: {}, sent: { title: { from: 'T', value: 'One' }, planned: { from: '', value: '2026-01-01' } } });
  const u2 = pendingSaves.begin('P', 'k', { updates: {}, sent: { title: { from: 'One', value: 'Two' } } });
  const failures: any[] = [];
  const off2 = pendingSaves.onFailed(ev => failures.push(ev));
  pendingSaves.settle(u1, false, null, Object.assign(new Error('x'), { status: 409, clash: true }));
  eq(pendingSaves.sentOf(u2), { title: { from: 'T', value: 'Two' } }, 'settle(failed): the later save now starts where the failed one started');
  eq([failures[0].sent, failures[0].clash], [{ planned: { from: '', value: '2026-01-01' } }, true], 'settle(failed): only fields that no later save carries are given out, and the clash is told');
  eq(pendingSaves.pendingEdits('P', 'k'), { title: { from: 'T', value: 'Two' } }, 'pendingEdits: a failed save does not count');
  pendingSaves.settle(u2, false, null, Object.assign(new Error('y'), { status: 500 }));
  off2();
  eq(['clash' in failures[1], failures[1].sent], [false, { title: { from: 'T', value: 'Two' } }], 'settle(failed): without a clash none is told');
  pendingSaves.__resetForTest();
}

// ── The chain: cardSave + api + pendingSaves + drafts and a fake server ── The world below
// is the panel as the model describes it: changes on top of the board's cards, an offered
// draft, saves that outlive the panel. It runs with the REAL modules. The server is a fake
// with a file, an mtime and a pause. The clock is fake too: api.ts waits for the pause with
// setTimeout, and here time only passes when the test says so.
// The key of a card in the project P, for drafts and row fields.
const at = (id: string) => cardKey('P', id);
type World = Awaited<ReturnType<typeof newWorld>>;
// The key of an item whose text is alone in the list, counted as the server does.
const nk = (text: string) => itemKeys([`- [ ] ${text}`], [0])[0];
// `rich`: card a gets a checklist, and a card m is written in Markdown with two items in its
// text.
async function newWorld(ids = ['a', 'b'], { rich = false }: { rich?: boolean } = {}) {
  const store = installStorage();
  pendingSaves.__resetForTest();
  __resetQueuesForTest();
  const file: { m: number; pause: boolean; cards: Record<string, any> } = {
    m: 1000, pause: false,
    cards: Object.fromEntries(ids.map(i => [i, { id: i, title: `t${i}`, description: `d${i}` }])),
  };
  // The fake server's view of the text, as the real one works it out (parser.ts): the items
  // with their rows, a preview, and the key of the text, which every change of the text
  // changes, a tick too.
  const setText = (k: any, text: string) => {
    k.markdown = text;
    k.description = `preview of ${text}`;
    k.checklist = text.split('\n').flatMap((line, row) => { const p = parseItemLine(line); return p ? [{ key: '', text: p.text, done: p.done, depth: 0, row }] : []; });
  };
  const keyFor = (k: any) => `n:${k.markdown ?? k.description ?? ''}|${(k.checklist || []).map((x: any) => `${x.text}${x.done ? 'x' : ' '}`).join(',')}`;
  // The keys of the items are counted by the server's own function: if two items have the
  // same text the key depends on the whole body, and changes with another row.
  const number = (k: any) => {
    const list: any[] = k.checklist || [];
    const body: string[] = typeof k.markdown === 'string' ? k.markdown.split('\n') : [k.description ?? '', ...list.map(p => `- [${p.done ? 'x' : ' '}] ${p.text}`)];
    const keys = itemKeys(body, list.map((p, i) => p.row ?? i + 1));
    list.forEach((p, i) => { p.key = keys[i]; });
    return k;
  };
  const view = (k: any) => ({ ...structuredClone(number(k)), ...((typeof k.markdown === 'string' || k.checklist) && { markdownKey: keyFor(k) }) });
  if (rich) {
    file.cards.a.checklist = [{ key: '', text: 'q1', done: false, depth: 0, row: null }];
    file.cards.m = { id: 'm', title: 'tm' };
    setText(file.cards.m, 'line 1\n- [ ] p1\n- [ ] p2\nline 4');
  }
  const log: string[] = [];                  // every PATCH that has reached the server: "200 a title", "409 b"
  const force: (string | null)[] = [];        // X-Wahss-Force per PATCH
  const lock: (string | null)[] = [];          // X-Wahss-Lock-Id per PATCH
  let wakers: (() => void)[] = [];
  // holdGet(n): n readings go through, then every reading is held (with the file as it was
  // when it was asked for) until releaseGet(i) releases the i:th or releaseAllGets() stops
  // holding.
  let letThrough = Infinity;
  let left = 0;                               // the pause comes back after this many writes (releaseOne)
  let uid = 100;                              // the identity of the items, which only the test sees
  let serverErrors = 0;                          // how many more PATCHes get a 500
  const held: (() => void)[] = [];
  const events = { written: (_id: string, _f: string, _before: string, _after: string) => {}, item: (_p: any, _body: any) => {}, normalize: (value: string) => value };
  const answer = (status: number, body: any) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const read = () => ({ mtime: file.m, columns: [{ id: 'backlog', cards: Object.values(file.cards).map(view) }] });
  const origFetch = globalThis.fetch, origTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (f: () => void) => { wakers.push(f); return 0; };
  globalThis.fetch = (async (url: string, o: any = {}) => {
    if (!o.method || o.method === 'GET') {
      const view = read();
      if (letThrough-- <= 0) await new Promise<void>(r => { held.push(r); });
      return answer(200, view);
    }
    if (file.pause) return answer(423, { error: 'paused', pause: { project: 'P' } });
    if (left > 0 && --left === 0) file.pause = true;
    const [, kind, , del, sub] = String(url).split('/');
    // Archiving and deleting: no mtime, and the answer is the whole board.
    if (o.method === 'DELETE' || sub === 'archive') {
      if (!file.cards[del]) { log.push(`404 ${del}`); return answer(404, { error: 'unknown card-id' }); }
      delete file.cards[del];
      file.m += 10;
      log.push(`200 ${del} ${sub ? 'archived' : 'deleted'}`);
      return answer(200, read());
    }
    // A move: PUT with the whole layout. A missing card gives 400, as on the server.
    if (kind === 'board') {
      const { mtime, columns } = JSON.parse(o.body);
      if (mtime !== file.m) { log.push('409 move'); return answer(409, { error: 'somebody else has changed the file', diskMtime: file.m }); }
      const order: string[] = columns[0].cards.map((k: any) => k.id);
      if ([...order].sort().join() !== Object.keys(file.cards).sort().join()) { log.push('400 move'); return answer(400, { error: 'the layout does not match' }); }
      file.cards = Object.fromEntries(order.map(k => [k, file.cards[k]]));
      file.m += 10;
      log.push('200 move');
      return answer(200, read());
    }
    const id = del;
    const body = JSON.parse(o.body);
    const { mtime, markdownKey, itemKey, itemDone, item, deleteItem, comment, commentKey, deleteComment, ...fields } = body;
    force.push(o.headers?.['X-Wahss-Force'] ?? null);
    lock.push(o.headers?.['X-Wahss-Lock-Id'] ?? null);
    // A tick, a new item and a new comment pass the card's lock (docs/api.md).
    const passesLock = Object.keys(fields).length === 0 && ((itemKey !== undefined && item === undefined) || (itemKey === undefined && deleteItem === undefined && item !== undefined) || (comment !== undefined && commentKey === undefined));
    if (v.ownLock && lock.at(-1) !== v.ownLock && !passesLock) { log.push(`423 ${id}`); return answer(423, { error: 'the card is locked' }); }
    if (serverErrors > 0) { serverErrors--; log.push(`500 ${id}`); return answer(500, { error: 'server error' }); }
    const k = file.cards[id];
    // An item or a comment is sent without an mtime (docs/api.md) and is then not compared.
    if (('mtime' in body && mtime !== file.m) || !k) { log.push(`409 ${id}`); return answer(409, { error: 'somebody else has changed the file', diskMtime: file.m }); }
    if (comment !== undefined || deleteComment !== undefined) {
      const list: any[] = k.comments || [];
      const key = commentKey ?? deleteComment;
      const c = key === undefined ? null : list.find(x => x.key === key);
      if (key !== undefined && !c) { log.push(`409 ${id} comment`); return answer(409, { error: 'the comment is gone', code: 'comment-unknown' }); }
      if (deleteComment !== undefined) k.comments = list.filter(x => x !== c);
      else if (!c) k.comments = [...list, { key: `c-${comment}`, at: '2026-12-24 10:00', author: 'human', text: comment }];
      else { c.text = comment; c.key = `c-${comment}`; c.edited = true; }
      file.m += 10;
      log.push(`200 ${id} comment`);
      return answer(200, { card: view(k), mtime: file.m });
    }
    if (itemKey !== undefined || item !== undefined || deleteItem !== undefined) {
      const list: any[] = number(k).checklist || [];
      const key = itemKey ?? deleteItem;
      const p = key === undefined ? null : list.find(x => x.key === key);
      if (key !== undefined && !p) { log.push(`409 ${id} item`); return answer(409, { error: 'the item is gone', code: 'item-unknown' }); }
      if (p) events.item(p, body);
      if (deleteItem !== undefined) k.checklist = list.filter(x => x !== p);
      else if (!p) k.checklist = [...list, { key: '', uid: ++uid, text: item, done: itemDone === true, depth: 0, row: null }];
      else {
        if (typeof item === 'string') p.text = item;
        if (typeof itemDone === 'boolean') {
          p.done = itemDone;
          if (typeof k.markdown === 'string') setText(k, k.markdown.split('\n').map((line: string, i: number) => (i === p.row ? setItemDone(line, itemDone) : line)).join('\n'));
        }
      }
      file.m += 10;
      log.push(`200 ${id} item`);
      return answer(200, { card: view(k), mtime: file.m });
    }
    if ('markdown' in fields) {
      if (!markdownKey) { log.push(`400 ${id}`); return answer(400, { error: 'send the key', code: 'markdown-key-missing' }); }
      if (markdownKey !== keyFor(k)) { log.push(`409 ${id} text`); return answer(409, { error: 'the text has changed', code: 'markdown-changed' }); }
    }
    for (const [f, v] of Object.entries(fields)) {
      events.written(id, f, k[f], String(v ?? ''));
      if (f === 'markdown') setText(k, events.normalize(String(v ?? '')));
      else k[f] = events.normalize(String(v ?? ''));
    }
    file.m += 10;
    log.push(`200 ${id} ${Object.keys(fields).sort().join(',')}`);
    return answer(200, { card: view(k), mtime: file.m });
  }) as any;

  let board: any = read();
  // The board that was DRAWN last: what the user sees, what the check compares with and
  // where the mtime of a save comes from. `when` tells when a new board is drawn: at once,
  // soon, or only when the test says so.
  let drawn: any = board;
  let when: () => 'now' | 'soon' | 'later' = () => 'now';
  let controlled = false;
  function draw() {
    drawn = board;
    // The card is gone from the drawn board: the panel goes away and writes the draft. (The
    // tests that do not control the drawing read the panel afterwards.)
    if (controlled && panel && !findCard(drawn.columns, panel.id)) { writeDraft(); panel = null; }
  }
  function put(next: any) {
    board = next;
    const n = when();
    if (n === 'now') draw(); else if (n === 'soon') queueMicrotask(draw);
  }
  let saving = false;                         // Board's "saving": started → finished
  const saver = createCardSaver({
    project: 'P', board: () => drawn, getBoard: getBoard as any, patchCard: patchCard as any,
    setBoard: f => put(f(board)),
    started: () => { saving = true; },
    finished: () => { saving = false; },
  });
  // `known` is the time of the draft that the panel knows of (drafts.ts → persistDraft).
  let panel: { id: string; edits: Edits; offer: Edits | null; known: number | null } | null = null;
  let running = 0;
  const outcome: Record<string, string> = {};   // how the last save of each card went
  const card = (id: string) => findCard(pendingSaves.overlay(drawn.columns, 'P'), id);
  pendingSaves.onSettled(ev => { if (panel?.id === ev.cardId) panel.edits = afterSave(panel.edits, ev.sent, ev.card); });
  pendingSaves.onFailed(ev => { if (panel?.id === ev.cardId) panel.edits = afterSave(panel.edits, ev.sent, false); });
  const tick = () => new Promise<void>(r => setImmediate(r));
  // Runs until nothing more happens. During a pause waiting saves stay.
  async function settleDown() {
    for (let i = 0; i < 500; i++) {
      await tick();
      if (running === 0 || file.pause) break;
      const now = wakers; wakers = []; for (const f of now) f();
    }
    await tick();
  }
  function writeDraft() {
    if (!panel) return;
    panel.known = persistDraft(at(panel.id), card(panel.id), { offer: panel.offer, pending: pendingSaves.pendingEdits('P', panel.id), edits: panel.edits, known: panel.known });
  }
  const v = {
    ownLock: null as string | null,              // the lock that the server has given the tab
    file, log, force, lock, store, settleDown, draw,
    get board() { return drawn; },
    get saving() { return saving; },
    drawWhen(f: typeof when) { when = f; controlled = true; },
    failNext(n = 1) { serverErrors = n; },
    get panel() { return panel; },
    get running() { return running; },
    events, outcome, card, writeDraft,
    draft: (id: string) => readDraft(at(id)),
    shown: () => shown(card(panel!.id), panel!.edits),
    unsaved: () => Object.keys(unsaved(panel!.edits, card(panel!.id))),
    clash: () => clashes(panel!.edits, card(panel!.id)),
    openCard(id: string) {
      const offered = unsaved(draftEdits(readDraft(at(id)), card(id)), card(id));
      panel = { id, edits: {}, offer: Object.keys(offered).length ? offered : null, known: readDraft(at(id))?.savedAt ?? null };
    },
    write(f: string, value: string) { panel!.edits = setField(panel!.edits, card(panel!.id), f, value, pendingSaves.pendingEdits('P', panel!.id)); },
    restore() { panel!.edits = { ...panel!.edits, ...panel!.offer }; panel!.offer = null; },
    keepMine() { panel!.edits = keepMine(panel!.edits, card(panel!.id)); },
    takeTheirs() { panel!.edits = takeTheirs(panel!.edits, card(panel!.id)); },
    // Close. What is unsaved is thrown away (the user says yes).
    close() {
      if (!panel) return;
      if (v.unsaved().length) { panel.edits = {}; panel.offer = null; }
      writeDraft();
      panel = null;
    },
    // The panel goes away without a question (the card is closed for input).
    leave() { panel = null; },
    // Save. Answers 'nothing' (nothing to save), 'check' (nothing was sent) or 'sent'.
    save({ force = false, lockId = null, relock }: { force?: boolean; lockId?: any; relock?: () => Promise<string | null> } = {}) {
      const id = panel!.id;
      const sent = unsaved(panel!.edits, card(id));
      if (!Object.keys(sent).length) return 'nothing';
      writeDraft();
      running++;
      const before = pendingSaves.getVersion();
      saver(id, sent, { force, lockId, relock }).then(() => { outcome[id] = 'landed'; }, (e: any) => { outcome[id] = e.clash ? 'clash' : `failed ${e.status}`; }).finally(() => { running--; });
      // A save that has passed the check is registered (begin) before the call returns.
      if (pendingSaves.getVersion() === before) return 'check';
      // During a pause the panel closes and the save goes on waiting.
      if (file.pause) { writeDraft(); panel = null; }
      return 'sent';
    },
    agent(id: string, f: string, value: string) { if (f === 'markdown') setText(file.cards[id], value); else file.cards[id][f] = value; file.m += 10; },
    // An agent ticks an item, and on a Markdown card its line in the text.
    agentTicks(id: string, key: string, done: boolean) {
      const k = file.cards[id] && number(file.cards[id]), p = (k?.checklist || []).find((x: any) => x.key === key);
      if (!p) return;
      p.done = done;
      if (typeof k.markdown === 'string') setText(k, k.markdown.split('\n').map((line: string, i: number) => (i === p.row ? setItemDone(line, done) : line)).join('\n'));
      file.m += 10;
    },
    // The user changes an item: a write of its own, without waiting for Save.
    item(id: string, change: Record<string, unknown>, options: { lockId?: any; relock?: () => Promise<string | null> } = {}) {
      running++;
      saver.item(id, change as any, options).then(() => { outcome[`${id}:item`] = 'landed'; }, (e: any) => { outcome[`${id}:item`] = `failed ${e.status}`; }).finally(() => { running--; });
    },
    // A write from a row field: tells whether it landed.
    row(id: string, change: Record<string, unknown>, textId?: string) {
      running++;
      return saver.item(id, change as any, { textId }).then(() => true, () => false).finally(() => { running--; });
    },
    setText, keyFor,
    // Board's own writes: the answer is the whole board, and after an error it is read
    // again.
    own(write: () => Promise<any>) {
      running++;
      return write().then(b => { put(b); return true; }, async () => { put(await getBoard('P')); return false; }).finally(() => { running--; });
    },
    // Archiving and deleting from the panel: if they land the card's draft goes too.
    gone(id: string, write: () => Promise<any>) { return v.own(write).then(ok => { if (ok) removeDraft(at(id)); return ok; }); },
    archive(id: string) { return v.gone(id, () => archiveCard('P', id)); },
    remove(id: string) { return v.gone(id, () => deleteCard('P', id)); },
    drag() {
      const [col] = drawn.columns, cards = [...col.cards].reverse();
      const mtime = drawn.mtime;
      put({ ...drawn, columns: [{ ...col, cards }] });
      v.own(() => saveBoard('P', { mtime, columns: [{ id: col.id, cards: cards.map((k: any) => ({ id: k.id })) }] }, async () => (await getBoard('P')).mtime));
    },
    // A card disappears from the file (an agent, git).
    vanish(id: string) { delete file.cards[id]; file.m += 10; },
    poll() { if (running === 0) put(read()); },
    pause() { file.pause = true; },
    async release() { file.pause = false; const now = wakers; wakers = []; for (const f of now) f(); await settleDown(); },
    // Lets ONE write out of the pause; the rest of the queue goes on waiting.
    async releaseOne() {
      left = 1; file.pause = false;
      const now = wakers; wakers = []; for (const f of now) f();
      await settleDown();
      for (let i = 0; i < 8; i++) await tick();
      left = 0; file.pause = true;
    },
    holdGet(n: number) { letThrough = n; },
    async releaseGet(i = 0) { held.splice(i, 1)[0]?.(); await settleDown(); },
    async releaseAllGets() { letThrough = Infinity; for (const r of held.splice(0)) r(); await settleDown(); },
    // The tab reloads: everything in memory is gone, the drafts and the file stay.
    reload() {
      writeDraft();
      panel = null; wakers = []; running = 0;
      pendingSaves.__resetForTest();
      __resetQueuesForTest();
      pendingSaves.onSettled(ev => { if (panel?.id === ev.cardId) panel.edits = afterSave(panel.edits, ev.sent, ev.card); });
      pendingSaves.onFailed(ev => { if (panel?.id === ev.cardId) panel.edits = afterSave(panel.edits, ev.sent, false); });
      board = read(); drawn = board; saving = false;
    },
    stop() { globalThis.fetch = origFetch; globalThis.setTimeout = origTimeout; pendingSaves.__resetForTest(); __resetQueuesForTest(); },
  };
  return v;
}
async function inWorld(fn: (v: World) => Promise<void>, options: { rich?: boolean } = {}) {
  const v = await newWorld(undefined, options);
  try {
    await fn(v);
    // Board's "saving" always goes off: if it gets stuck the board is never read again.
    if (v.running === 0) eq(v.saving, false, 'chain: no save left, "saving" is off');
  } finally { v.stop(); }
}
// The title is saved during a pause (the panel closes), and the card is opened again.
async function titleInPause(v: World, id = 'a') {
  v.openCard(id); v.write('title', 'my title'); v.pause();
  eq(v.save(), 'sent', 'chain: the title is sent during the pause');
  await v.settleDown();
  eq([v.panel, v.log], [null, []], 'chain: the panel closed and nothing has reached the file');
}

// c1, c2: the TEXT in the file changes while the title waits, and the card is open again.
await inWorld(async v => {
  await titleInPause(v);
  v.openCard('a');
  eq([v.shown().title, v.unsaved()], ['my title', []], 'c1: the reopened panel shows the waiting value, and nothing counts as changed');
  v.agent('a', 'description', 'the agent\'s text');
  await v.release();
  eq(v.log, ['409 a', '200 a title'], 'c1: the title lands after the retry');
  eq([v.shown().description, v.unsaved(), v.clash()], ['the agent\'s text', [], []], 'c1/c2: the agent\'s text is shown, nothing counts as changed and there is no clash');
  eq(v.save(), 'nothing', 'c1: Save has nothing to send');
  v.close();
  eq([v.file.cards.a.description, v.draft('a')], ['the agent\'s text', null], 'c2: the agent\'s text stays, and no draft is left');
});

// c3: title and text wait in a save each. The TITLE in the file changes.
await inWorld(async v => {
  await titleInPause(v);
  v.openCard('a'); v.write('description', 'my text');
  eq(v.save(), 'sent', 'c3: the text is queued behind the title');
  v.agent('a', 'title', 'the agent\'s title');
  await v.release();
  eq(v.log, ['409 a', '409 a', '200 a description'], 'c3: the title fails, the text is retried on its own and lands');
  eq([v.file.cards.a.title, v.file.cards.a.description], ['the agent\'s title', 'my text'], 'c3: the agent\'s title stays, the text landed');
  eq(draftEdits(v.draft('a'), v.card('a')), { title: { from: 'ta', value: 'my title' } }, 'c3: the title is still in the draft with its starting value, the text is removed');
  eq([...pendingSaves.failedIds('P')], ['a'], 'c3: the card has the mark "not saved"');
  v.openCard('a'); v.restore();
  eq(v.clash(), ['title'], 'c3: Restore shows the clash at once');
});

// c3 the other way (A1): the TEXT in the file changes. The title lands, and the text may
// not borrow its mtime.
await inWorld(async v => {
  await titleInPause(v);
  v.openCard('a'); v.write('description', 'my text');
  v.save();
  v.agent('a', 'description', 'the agent\'s text');
  await v.release();
  eq(v.log, ['409 a', '200 a title', '409 a'], 'A1 same card: the title lands, the text gets its own 409 and is not sent again');
  eq([v.file.cards.a.title, v.file.cards.a.description], ['my title', 'the agent\'s text'], 'A1 same card: the agent\'s text is not overwritten');
  eq(v.outcome.a, 'clash', 'A1 same card: the save fails as a clash');
  eq(draftEdits(v.draft('a'), v.card('a')), { description: { from: 'da', value: 'my text' } }, 'A1 same card: the text is still in the draft');
});

// A1, two cards in the same pause: the agent changes the text of the other.
await inWorld(async v => {
  await titleInPause(v);
  v.openCard('b'); v.write('description', 'my b');
  v.save();
  v.agent('b', 'description', 'the agent\'s b');
  await v.release();
  eq(v.log, ['409 a', '200 a title', '409 b'], 'A1 two cards: the save of the other card gets its own 409');
  eq([v.file.cards.b.description, v.outcome.b], ['the agent\'s b', 'clash'], 'A1 two cards: the agent\'s text stays, clash on the other card');
});

// F1: A is archived or deleted in the pause, B's text is saved, and the agent changes B.
// The archiving has no mtime and always goes through. Its answer covers the agent's change,
// and B may not borrow it.
for (const [what, write] of [['archived', (v: World) => v.archive('a')], ['deleted', (v: World) => v.remove('a')]] as const) {
  for (const [fields, beforePause] of [['description', false], ['description', true], ['title', false]] as const) {
    await inWorld(async v => {
      const name = `F1 ${what}, the agent changes ${fields} ${beforePause ? 'before' : 'during'} the pause`;
      if (beforePause) v.agent('b', fields, 'by the agent');
      v.pause();
      write(v);
      await v.settleDown();
      v.openCard('b'); v.write('description', 'my b');
      eq(v.save(), 'sent', `${name}: the text is queued`);
      if (!beforePause) v.agent('b', fields, 'by the agent');
      await v.release();
      if (fields === 'description') {
        eq([v.log, v.file.cards.b.description, v.outcome.b], [[`200 a ${what}`, '409 b'], 'by the agent', 'clash'], `${name}: clash, the agent's text stays`);
        eq(draftEdits(v.draft('b'), v.card('b')), { description: { from: 'db', value: 'my b' } }, `${name}: the user's text is in the draft`);
      } else {
        eq([v.log, v.file.cards.b], [[`200 a ${what}`, '409 b', '200 b description'], { id: 'b', title: 'by the agent', description: 'my b' }], `${name}: different fields, both are in the file`);
      }
    });
  }
}

// Two saves in the same pause, the file rewritten with the same content: both land. The
// server normalizes what it writes, so the second save must be compared with what LANDED,
// not with what was sent.
await inWorld(async v => {
  v.events.normalize = value => `${value}~`;
  await titleInPause(v);
  v.openCard('a'); v.write('title', 'my second title');
  v.save();
  v.file.m += 10;                                // a git hook: new mtime, same content
  await v.release();
  eq(v.log, ['409 a', '200 a title', '409 a', '200 a title'], 'same card twice: each compares itself and lands');
  eq([v.file.cards.a.title, v.draft('a'), [...pendingSaves.failedIds('P')]], ['my second title~', null, []], 'same card twice: the last one wins, no draft and no "not saved"');
});

// b4B: A waits. B is open with unsaved text, and the agent changes B's text.
await inWorld(async v => {
  await titleInPause(v);
  v.openCard('b'); v.write('description', 'my b');
  v.agent('b', 'description', 'the agent\'s b');
  await v.release();
  eq(v.log, ['409 a', '200 a title'], 'b4B: A lands after the retry');
  eq(v.clash(), ['description'], 'b4B: the clash is seen on B as soon as the board has been read, the starting value stays');
  eq([v.save(), v.log.length, v.file.cards.b.description], ['check', 2, 'the agent\'s b'], 'b4B/b3: Save with the clash shown sends nothing');
  v.takeTheirs();
  eq([v.shown().description, v.unsaved()], ['the agent\'s b', []], 'b4B: the other button takes the agent\'s text');
});

// A2: between the retry and the next reading the board has an old text on B.
await inWorld(async v => {
  await titleInPause(v);
  v.openCard('b'); v.write('description', 'my b');
  v.agent('b', 'description', 'the agent\'s b');
  v.holdGet(1);                                 // the reading of the retry goes through, the one after it landed is held
  await v.release();
  eq(v.log, ['409 a', '200 a title'], 'A2: A has landed');
  eq([v.board.mtime, v.card('b')!.description], [1000, 'db'], 'A2: the board keeps its old mtime until it has been read again');
  eq(v.save(), 'sent', 'A2: B is saved against the old text');
  await v.settleDown();
  await v.releaseGet(1);                          // B's reading after its 409; A's is still held
  eq(v.log, ['409 a', '200 a title', '409 b'], 'A2: B gets 409 and compares, nothing is written');
  eq([v.file.cards.b.description, v.clash()], ['the agent\'s b', ['description']], 'A2: the agent\'s text stays, clash on B');
  await v.releaseAllGets();
  eq([v.board.mtime, v.card('b')!.description], [v.file.m, 'the agent\'s b'], 'A2: after the reading the board has the file\'s mtime and text');
});

// B2: a draft that only changed the title. The agent changes the text. Restore and save.
await inWorld(async v => {
  v.openCard('a'); v.write('title', 'my title'); v.writeDraft();
  v.reload();
  v.agent('a', 'description', 'the agent\'s text'); v.poll();
  v.openCard('a');
  eq(v.panel!.offer, { title: { from: 'ta', value: 'my title' } }, 'B2: the draft only offers the title');
  v.restore();
  eq([v.shown().description, v.clash()], ['the agent\'s text', []], 'B2: after Restore the agent\'s text is shown, no clash');
  v.save(); await v.settleDown();
  eq(v.log, ['200 a title'], 'B2: only the title is sent');
  eq([v.file.cards.a.description, v.draft('a')], ['the agent\'s text', null], 'B2: the agent\'s text stays and the draft is removed');
});

// An older draft (without starting values) and a changed file.
await inWorld(async v => {
  v.store.set('wahss-draft:a', JSON.stringify({ savedAt: 1, title: 'my title', description: 'da', priority: '', type: '', assigned: '', size: '', planned: '' }));
  v.agent('a', 'description', 'the agent\'s text'); v.poll();
  v.openCard('a'); v.restore();
  eq([v.clash(), v.save(), v.log], [['title', 'description'], 'check', []], 'old draft: a clash in every field, and Save sends nothing');
  v.takeTheirs();
  eq([v.shown(), v.unsaved()].map(x => JSON.stringify(x)), [JSON.stringify({ title: 'ta', description: 'the agent\'s text', markdown: '', priority: '', type: '', assigned: '', size: '', planned: '' }), '[]'], 'old draft: the other button takes the file\'s values');
});

// b2: the same field changes once more after the clash. b3: Save while the clash is shown.
await inWorld(async v => {
  v.openCard('a'); v.write('description', 'my text');
  v.agent('a', 'description', 'agent 1');
  v.save(); await v.settleDown();
  eq([v.log, v.clash(), v.outcome.a], [['409 a'], ['description'], 'clash'], 'b2: 409, the comparison gives a clash, no retry');
  eq(v.card('a')!.description, 'agent 1', 'b2: the board shows exactly the reading that was compared');
  eq([v.save(), v.log], ['check', ['409 a']], 'b3: Save with the clash shown sends nothing');
  v.agent('a', 'description', 'agent 2');
  v.keepMine();
  eq(v.clash(), [], 'b2: Keep mine solves the clash with what was shown');
  v.save(); await v.settleDown();
  eq([v.log, v.file.cards.a.description, v.clash()], [['409 a', '409 a'], 'agent 2', ['description']], 'b2: the field changed again: a new clash, the agent\'s second text is not overwritten');
  v.keepMine(); v.save(); await v.settleDown();
  eq([v.log[2], v.file.cards.a.description, v.unsaved()], ['200 a description', 'my text', []], 'b2: Keep mine against what the user has now seen lands');
});

// A 409 without a clash in the fields, twice in a row: the error goes on without a clash.
await inWorld(async v => {
  v.openCard('a'); v.write('title', 'my title');
  v.agent('b', 'title', 'the agent\'s b');
  v.holdGet(0);
  v.save(); await v.settleDown();
  v.file.m += 10;                                // the file changes again between the reading and the retry
  await v.releaseAllGets();
  eq([v.log, v.outcome.a], [['409 a', '409 a'], 'failed 409'], '409 twice: one retry, then an error without a clash');
  eq([v.unsaved(), v.clash(), v.file.cards.a.title], [['title'], [], 'ta'], '409 twice: the change is unsaved again, no clash, nothing was written');
  eq(v.board.mtime, v.file.m, '409 twice: the board is read again');
});

// The reading after a retry must not take the board back. Two cards in the same pause, the
// file rewritten: both land after a retry each, and the first reading, asked for before the
// second landing, comes last.
await inWorld(async v => {
  await titleInPause(v);
  v.openCard('b'); v.write('title', 'my b');
  v.save();
  v.file.m += 10;
  // The readings of the two comparisons go through, the two after them are held. (The order
  // is the code's: a's reading is asked for before b's comparison, because api.ts reads the
  // body of the 409 first. If it is turned around b gets stuck, and the line below tells.)
  v.holdGet(1);
  await v.release();
  await v.releaseGet(1);                          // b's comparison; a's reading (0) is still held
  eq([v.log, v.card('b')!.title, v.board.mtime], [['409 a', '200 a title', '409 b', '200 b title'], 'my b', 1000], 'reading again: both have landed, the board shows them and waits for the reading');
  await v.releaseGet(0);                          // a's reading, asked for before b landed
  eq([v.card('a')!.title, v.card('b')!.title], ['my title', 'my b'], 'reading again: an older reading does not take back what landed after it');
  await v.releaseAllGets();
  eq([v.card('b')!.title, v.board.mtime], ['my b', v.file.m], 'reading again: the latest reading is used');
});
// … and not a board that has got a newer reading in another way either (a move that landed,
// a poll).
await inWorld(async v => {
  await titleInPause(v);
  v.file.m += 10;
  v.holdGet(1);
  await v.release();
  v.agent('b', 'title', 'the agent\'s b');
  v.poll();
  eq(v.card('b')!.title, 'the agent\'s b', 'reading again: the board got a newer reading in the meantime');
  await v.releaseAllGets();
  eq([v.card('b')!.title, v.board.mtime], ['the agent\'s b', v.file.m], 'reading again: an older reading never replaces a newer board');
});

// The card disappears from the file while the user has unsaved text: every field clashes,
// nothing is written, and the text is still in the panel and in the draft.
await inWorld(async v => {
  v.openCard('a'); v.write('description', 'my text');
  delete v.file.cards.a; v.file.m += 10;
  eq(v.save(), 'sent', 'card gone: the board knows nothing yet, the save is sent');
  await v.settleDown();
  eq([v.log, v.outcome.a, v.card('a')], [['409 a'], 'clash', null], 'card gone: 409, the comparison finds no card, and the board that is shown does not have it');
  eq(v.clash(), ['description'], 'card gone: the change is a clash');
  v.writeDraft();
  eq(draftEdits(v.draft('a'), null), { description: { from: 'da', value: 'my text' } }, 'card gone: the text is in the draft with its starting value');
});

// A forced write only passes the lock. The check and the retry apply.
await inWorld(async v => {
  v.openCard('a'); v.write('title', 'my title');
  v.agent('a', 'description', 'the agent\'s text');
  v.save({ force: true }); await v.settleDown();
  eq([v.log, v.force], [['409 a', '200 a title'], ['1', '1']], 'forced, another field changed: the retry lands and carries force too');
  eq(v.file.cards.a.description, 'the agent\'s text', 'forced: the agent\'s text stays');
  v.poll(); v.openCard('a'); v.write('title', 'my second');
  v.agent('a', 'title', 'the agent\'s title');
  v.save({ force: true }); await v.settleDown();
  eq([v.log.slice(2), v.file.cards.a.title, v.clash()], [['409 a'], 'the agent\'s title', ['title']], 'forced, the same field changed: clash, nothing is written');
  eq([v.save({ force: true }), v.log.length], ['check', 3], 'forced: the check applies with force too');
});

// Discard while a save waits: the draft keeps what waits.
await inWorld(async v => {
  await titleInPause(v);
  v.openCard('a'); v.write('description', 'text that is discarded'); v.writeDraft();
  eq(Object.keys(draftEdits(v.draft('a'), v.card('a'))).sort(), ['description', 'title'], 'discard: the draft has what waits and what is unsaved');
  v.close();
  eq(draftEdits(v.draft('a'), v.card('a')), { title: { from: 'ta', value: 'my title' } }, 'discard: what was unsaved is gone, what waits stays');
  await v.release();
  eq([v.file.cards.a.title, v.file.cards.a.description, v.draft('a')], ['my title', 'da', null], 'discard: the save lands, the discarded text is not written, the draft is removed');
});

// The user writes more during a save: no false clash when it lands.
await inWorld(async v => {
  v.openCard('a'); v.write('title', 'my title');
  v.save();
  v.write('title', 'my title, longer');
  await v.settleDown();
  eq([v.log, v.unsaved(), v.clash()], [['200 a title'], ['title'], []], 'writes more: the new text is unsaved, and the user\'s own save is no clash');
  v.writeDraft();
  eq(draftEdits(v.draft('a'), v.card('a')), { title: { from: 'my title', value: 'my title, longer' } }, 'writes more: the draft has the new text');
});

// B5: writes more during a save and closes before it has landed. The draft has the new
// text, and when the save lands it is no clash with the user's own text.
await inWorld(async v => {
  v.events.normalize = value => `${value}~`;
  await titleInPause(v);
  v.openCard('a'); v.write('title', 'my title, longer'); v.writeDraft();
  v.reload();                               // the tab closes with the save in the queue: only the draft is left
  v.openCard('a');
  eq(v.panel!.offer, { title: { from: 'my title', value: 'my title, longer' } }, 'B5: the draft offers what was written on top of what waited');
  v.restore();
  eq(v.clash(), ['title'], 'B5: the save never landed: the starting value is not in the file, and it shows as a clash');
});

// "Saving" goes off also when the save fails. If it gets stuck the board is never read
// again.
for (const [what, setUp, outcome] of [
  ['clash', (v: World) => v.agent('a', 'title', 'by the agent'), 'clash'],
  ['server error', (v: World) => v.failNext(), 'failed 500'],
  ['a card that is gone', (v: World) => v.vanish('a'), 'clash'],
] as const) {
  await inWorld(async v => {
    v.openCard('a'); v.write('title', 'my title');
    setUp(v);
    v.save();
    eq(v.saving, true, `saving: on while the save is on its way (${what})`);
    await v.settleDown();
    eq([v.outcome.a, v.saving], [outcome, false], `saving: off when the save fails because of ${what}`);
  });
}

// The board gets the landed card before the save is settled: otherwise the card shows the
// file's old value in between.
await inWorld(async v => {
  const atSettle: string[] = [];
  pendingSaves.onSettled(() => atSettle.push(v.card('a')!.title));
  v.openCard('a'); v.write('title', 'my title');
  v.save(); await v.settleDown();
  eq(atSettle, ['my title'], 'settling: the card shows the landed value already when the listeners are told');
});

// F2: the original value is written back while the field is on its way. It is shown, it is
// in the draft, and it can be saved when the first one has landed.
await inWorld(async v => {
  v.openCard('a'); v.write('title', 'my title');
  v.save();
  v.write('title', 'ta');
  eq([v.shown().title, v.unsaved(), v.clash()], ['ta', ['title'], []], 'F2: the original value is shown in the field, is unsaved, and is no clash with the user\'s own save');
  v.writeDraft();
  eq(draftEdits(v.draft('a'), v.card('a')).title.value, 'ta', 'F2: it is in the draft');
  await v.settleDown();
  eq([v.shown().title, v.unsaved(), v.clash()], ['ta', ['title'], []], 'F2: stays when the first save has landed');
  v.save(); await v.settleDown();
  eq([v.log, v.file.cards.a.title, v.unsaved()], [['200 a title', '200 a title'], 'ta', []], 'F2: and is saved');
});
await inWorld(async v => {
  v.openCard('a'); v.write('title', 'my title');
  v.failNext(); v.save();
  v.write('title', 'ta');
  await v.settleDown();
  eq([v.shown().title, v.unsaved(), v.panel!.edits], ['ta', [], {}], 'F2: if the first one fails the original value is in the file, and nothing is unsaved');
});

// F3: the save starts before the answer about the lock has come. It waits for the lock and
// carries it, otherwise it fails on the panel's own lock. The card shows the value in the
// meantime.
await inWorld(async v => {
  const released: string[] = [];
  pendingSaves.__setIoForTest({ release: async id => { released.push(id); return { status: 200 }; } });
  let respond: (id: string | null) => void = () => {};
  const response = new Promise<string | null>(r => { respond = r; });
  v.openCard('a'); v.write('title', 'my title');
  v.save({ lockId: response });
  eq([v.log, v.card('a')!.title], [[], 'my title'], 'F3: nothing is sent until the answer about the lock has come, but the card shows what waits');
  const before = [...pendingSaves.pendingIds('P')];
  await new Promise<void>(r => { setImmediate(r); });
  eq([v.log, before], [[], ['a']], 'F3: … and the save is registered in the meantime');
  respond('lock-1');
  await v.settleDown();
  eq([v.log, v.lock], [['200 a title'], ['lock-1']], 'F3: the save carries the lock that came');
  eq(released, ['lock-1'], 'F3: the save held the lock and released it when it had landed');
});
await inWorld(async v => {
  v.openCard('a'); v.write('title', 'my title');
  v.save({ lockId: Promise.resolve(null) });
  await v.settleDown();
  eq([v.log, v.lock], [['200 a title'], [null]], 'F3: if no lock came the save is sent without');
});

// A changed text of an item obeys the lock like a save: it waits for the answer, carries
// the lock and holds it until it has landed. A tick holds no lock.
await inWorld(async v => {
  const released: string[] = [];
  pendingSaves.__setIoForTest({ release: async id => { released.push(id); return { status: 200 }; } });
  let respond: (id: string | null) => void = () => {};
  const response = new Promise<string | null>(r => { respond = r; });
  v.item('a', { itemKey: nk('q1'), item: 'new text' }, { lockId: response });
  await new Promise<void>(r => { setImmediate(r); });
  eq(v.log, [], 'item and lock: nothing is sent until the answer about the lock has come');
  respond('lock-1');
  await v.settleDown();
  eq([v.log, v.lock, released], [['200 a item'], ['lock-1'], ['lock-1']], 'item and lock: the changed text carries the lock, holds it and releases it when it has landed');
  v.item('a', { itemKey: nk('new text'), itemDone: true }, { lockId: Promise.resolve('lock-2') });
  await v.settleDown();
  eq([v.log.at(-1), released], ['200 a item', ['lock-1']], 'item and lock: a tick holds no lock');
}, { rich: true });

// A comment is a write of its own, like an item: no mtime, and the board keeps its old one
// and reads again. A new one passes the card's lock, a changed and a removed one carry and
// hold it.
await inWorld(async v => {
  const released: string[] = [];
  pendingSaves.__setIoForTest({ release: async id => { released.push(id); return { status: 200 }; } });
  v.ownLock = 'lock-1';
  const before = v.board.mtime;
  v.agent('b', 'title', 'by the agent');
  v.item('a', { comment: 'my status' }, { lockId: null });
  eq(v.card('a')!.comments.map((c: any) => [c.text, !!c.pending]), [['my status', true]], 'comment: is shown while it is being written');
  await v.settleDown();
  eq([v.log, v.lock, v.file.cards.a.comments.map((c: any) => c.text), v.file.cards.b.title], [['200 a comment'], [null], ['my status'], 'by the agent'], 'comment: lands without mtime and without a lock, and the agent\'s title stays');
  eq(v.board.mtime > before && v.card('b')!.title === 'by the agent', true, 'comment: the board is read again afterwards');
  const key = v.card('a')!.comments[0].key;
  v.item('a', { comment: 'changed', commentKey: key }, { lockId: Promise.resolve('lock-1') });
  await v.settleDown();
  v.item('a', { deleteComment: v.card('a')!.comments[0].key }, { lockId: 'lock-1' });
  await v.settleDown();
  eq([v.log.slice(1), v.lock.slice(1), v.file.cards.a.comments, released], [['200 a comment', '200 a comment'], ['lock-1', 'lock-1'], [], ['lock-1', 'lock-1']], 'comment: a changed and a removed one carry the lock, hold it and release it');
  v.item('a', { comment: 'x', commentKey: 'does-not-exist' }, { lockId: 'lock-1' });
  await v.settleDown();
  eq([v.log.at(-1), v.outcome['a:item']], ['409 a comment', 'failed 409'], 'comment: a key that does not exist is not retried');
});

// A row whose text is on its way is locked (pendingSaves.overlay): the panel sends nothing
// more about it. If a write goes out with the old key anyway it is never pointed at another
// row, the server answers 409.
await inWorld(async v => {
  v.agent('a', 'comments', [{ key: 'c-one', at: '2026-12-24 09:00', author: 'human', text: 'one' }] as any);
  v.poll();
  v.pause();
  v.item('a', { comment: 'two', commentKey: 'c-one' });
  v.item('a', { itemKey: nk('q1'), item: 'q1 corrected' });
  eq([v.card('a')!.comments.map((c: any) => [c.text, !!c.pending]), v.card('a')!.checklist.map((p: any) => [p.text, !!p.pending])], [[['two', true]], [['q1 corrected', true]]], 'locked row: the card shows the new text, locked, while it is on its way');
  v.item('a', { comment: 'three', commentKey: 'c-one' });
  v.item('a', { itemKey: nk('q1'), itemDone: true });
  await v.release();
  eq([v.log, v.file.cards.a.comments.map((c: any) => c.text), v.file.cards.a.checklist.map((p: any) => [p.text, p.done])], [['200 a comment', '200 a item', '409 a comment', '409 a item'], ['two'], [['q1 corrected', false]]],
    'locked row: a write with the old key is never pointed at another row');
  eq([v.card('a')!.comments.map((c: any) => [c.text, !!c.pending]), v.card('a')!.checklist.map((p: any) => !!p.pending)], [[['two', false]], [false]], 'locked row: unlocked when the write has landed');
}, { rich: true });
// N1: a text that existed before is not the same row. The item is renamed, a new one gets
// the old text, and the click is about the new one.
for (const [what, change, expected] of [['delete', (k: string) => ({ deleteItem: k }), [['Buy milk', false]]], ['tick', (k: string) => ({ itemKey: k, itemDone: true }), [['Buy milk', false], ['Buy', true]]]] as [string, (k: string) => any, any][]) {
  await inWorld(async v => {
    v.agent('a', 'checklist', [{ key: '', text: 'Buy', done: false, depth: 0, row: null }] as any);
    v.poll();
    const lastItem = () => v.card('a')!.checklist.at(-1);
    v.item('a', { itemKey: lastItem().key, item: 'Buy milk' }); await v.settleDown();
    v.item('a', { item: 'Buy' }); await v.settleDown();
    eq(lastItem().text, 'Buy', `N1 ${what}: the new item is last`);
    v.item('a', change(lastItem().key)); await v.settleDown();
    eq(v.file.cards.a.checklist.map((p: any) => [p.text, p.done]), expected, `N1 ${what}: the click hits the new item, never the renamed one`);
  });
}
// N2: random clicks on the rows that can be clicked, few texts (so many twins), and the
// writes land one at a time. The test knows the identity of every item: a click never hits
// another item than the one the user saw, and without another writer no click fails with
// 409.
{
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pick = <T>(a: T[]): T => a[Math.floor(random() * a.length)];
  // A text with characters that are encoded: the file does not show it as the overlay does.
  const W = ['A', 'B', 'Tom > Jerry & co'];
  for (const [name, serverErrors] of [['only the user', false], ['the user, with server errors', true]] as [string, boolean][]) {
    let wrongRow = 0, refusedCount = 0, writes = 0, example = '';
    for (let run = 1; run <= 400; run++) {
      seed = run * 7919; for (let i = 0; i < 4; i++) random();
      const v = await newWorld(['a']);
      let u = 1;
      const sequence: string[] = [];
      v.file.cards.a.checklist = [0, 1, 2].map(() => ({ key: '', uid: u++, text: pick(W), done: false, depth: 0, row: null }));
      v.poll();
      sequence.push(v.file.cards.a.checklist.map((p: any) => p.text).join());
      v.events.item = (p, body) => { if (p.uid !== body._uid) { wrongRow++; example ||= `sequence ${run}: ${sequence.join(' | ')}`; } };
      v.pause();
      const send = (change: any, p?: any) => { sequence.push(JSON.stringify(change)); v.item('a', { ...change, _uid: p?.uid }); };
      for (let i = 0; i < 14; i++) {
        const p: any = pick(v.card('a')!.checklist.filter((x: any) => !x.pending) as any[]);
        const op = pick(['new', 'change', 'change', 'delete', 'tick', 'tick', 'step', 'step', 'step']);
        if (op === 'step') { if (serverErrors && v.running && random() < 0.15) v.failNext(); await v.releaseOne(); sequence.push('(lands)'); }
        else if (op === 'new') send({ item: pick(W) });
        else if (!p) continue;
        else if (op === 'change') send({ itemKey: p.key, item: pick(W.filter(w => w !== p.text)) }, p);
        else if (op === 'delete') send({ deleteItem: p.key }, p);
        else send({ itemKey: p.key, itemDone: !p.done }, p);
      }
      await v.release();
      refusedCount += v.log.filter(l => l.startsWith('409')).length;
      writes += v.log.filter(l => l.startsWith('200')).length;
      v.stop();
    }
    eq([wrongRow, refusedCount, example], [0, 0, ''], `N2 ${name}: no click on the wrong row, and no 409`);
    truthy(writes > 1500, `N2 ${name}: the sequences do write (${writes})`);
  }
}
// The row fields as the panel uses them (CardDetailPanel.tsx → sendText): the entries in
// rowStore.ts, what is on its way from the queue, and the write through the saver.
const rowFields = (v: World, id = 'a') => {
  const onWay = () => pendingSaves.pendingTexts('P', id);
  const r = {
    onWay,
    write: (place: string, text: string) => updateRows(at(id), x => write(x, place, text)),
    pencil: (place: Slot, from: string) => updateRows(at(id), x => open(x, place, from)),
    send(textId: string, to: Slot = textId) {
      const e = getRows(at(id))[textId];
      if (!e || !e.text.trim() || !sendable(to, v.card(id))) return false;
      const fresh = newTextId();
      updateRows(at(id), x => send(x, textId, fresh, to));
      void v.row(id, toChange(to, getRows(at(id))[fresh].text), fresh);
      return true;
    },
    fields: (place: Slot) => getRows(at(id))[place]?.text ?? '',
    loose: (fields: Kind[] = ['comment', 'item']) => looseTexts(getRows(at(id)), onWay(), v.card(id), { fields }),
    // The texts that are shown as unsaved, in a field or in the box.
    unsaved: () => Object.entries(getRows(at(id))).filter(([i, e]) => hasUnsent({ [i]: e }, onWay())).map(([, e]) => e.text),
  };
  return r;
};
const items = (v: World) => (v.file.cards.a.checklist || []).map((p: any) => p.text);
const thread = (v: World) => (v.file.cards.a.comments || []).map((c: any) => c.text);
// N3: two texts in the same field in the same pause. The first fails, the second lands.
await inWorld(async v => {
  const r = rowFields(v);
  v.pause();
  r.write('comment:new', 'one'); r.send('comment:new');
  r.write('comment:new', 'two'); r.send('comment:new');
  v.failNext();
  await v.release();
  eq([thread(v), r.unsaved(), r.fields('comment:new')], [['two'], ['one'], ''], 'N3: the one that failed is still there, the other landed, the field is empty');
  eq(r.loose().map(e => [e.text, e.why, e.to]), [['one', 'unsaved', 'comment:new']], 'N3: the one that failed is shown in the box, and can be sent again');
  r.send(r.loose()[0].id, r.loose()[0].to!); await v.settleDown();
  eq([[...thread(v)].sort(), r.unsaved(), getRows(at('a'))], [['one', 'two'], [], {}], 'N3: Try again lands and drops the text');
});
// N4: the pencil on another row opens one more field.
await inWorld(async v => {
  const r = rowFields(v);
  r.pencil('item:k1', 'the one'); r.write('item:k1', 'my one');
  r.pencil('item:k2', 'the two');
  eq([r.fields('item:k1'), r.fields('item:k2'), r.unsaved()], ['my one', 'the two', ['my one']], 'N4: the text in the first field stays, and an untouched field is not unsaved');
  r.pencil('item:k1', 'the one');
  eq(r.fields('item:k1'), 'my one', 'N4: the pencil on a row that is already open does not touch the text');
});
// N5: Save as new carries only the text of the entry.
await inWorld(async v => {
  const r = rowFields(v);
  r.write('item:new', 'half written');
  r.pencil('item:gone', 'old'); r.write('item:gone', 'my text');
  eq(r.loose().map(e => [e.text, e.from, e.why, e.to]), [['my text', 'old', 'rowGone', 'item:new']], 'N5: the row is gone: the text is shown in the box with what it was about');
  r.send('item:gone', 'item:new'); await v.settleDown();
  eq([items(v), r.fields('item:new')], [['my text'], 'half written'], 'N5: only the text of the entry is sent, and the field for a new item is untouched');
});
// N7: two new items in the same pause.
await inWorld(async v => {
  const r = rowFields(v), seen = new Set<string>();
  v.pause();
  r.write('item:new', 'a'); r.send('item:new');
  eq(r.fields('item:new'), '', 'N7: the field is empty as soon as the text has been sent');
  r.write('item:new', 'b'); r.send('item:new');
  const off = pendingSaves.subscribe(() => r.unsaved().forEach(x => seen.add(x)));
  await v.releaseOne();
  eq([r.unsaved(), r.fields('item:new')], [[], ''], 'N7: the first has landed, the second is on its way and not unsaved');
  await v.release(); off();
  eq([items(v), [...seen], getRows(at('a'))], [['a', 'b'], [], {}], 'N7: both land in order, and neither was shown as unsaved');
});
// N8: the same text is already in the file, and the page is reloaded while the new one is
// on its way.
await inWorld(async v => {
  const r = rowFields(v);
  v.agent('a', 'comments', [{ key: 'c-ok', at: '2026-12-24 09:00', author: 'human', text: 'ok' }] as any);
  v.poll(); v.pause();
  r.write('comment:new', 'ok'); r.send('comment:new');
  v.reload();
  eq([r.loose().map(e => [e.text, e.why, e.to]), r.fields('comment:new')], [[['ok', 'unsaved', 'comment:new']], ''], 'N8: the text is still there and is shown in the box');
});
// N8b: two texts that only differ in their tags, and two that are the same. Only the one
// whose write is confirmed goes away.
for (const [one, two] of [['Fix `<title>`', 'Fix `<head>`'], ['same', 'same']]) await inWorld(async v => {
  const r = rowFields(v);
  for (const text of [one, two]) { v.failNext(); r.write('comment:new', text); r.send('comment:new'); await v.settleDown(); }
  r.send(r.loose()[0].id, r.loose()[0].to!); await v.settleDown();
  eq([thread(v).length, r.unsaved()], [1, [two]], `N8b: ${one}: the other text is still there`);
});
// N9: when an answer lands the text is never seen as unsaved, not even in between.
await inWorld(async v => {
  const r = rowFields(v), seen: string[] = [];
  r.write('comment:new', 'new'); r.send('comment:new');
  const off = [pendingSaves.subscribe(() => seen.push(...r.unsaved()))];
  await v.settleDown(); off.forEach(f => f());
  eq([thread(v), seen, getRows(at('a'))], [['new'], [], {}], 'N9: landed without having been shown as unsaved');
});
// N10: the archiving waits for the writes of the card. If one of them fails nothing is
// archived. While it waits the card is closed for input.
const archive = (v: World, saveFirst: () => Promise<unknown> = async () => {}) => {
  const out = { answer: 'waiting' };
  void closeCard('P', 'a', () => v.archive('a').then(ok => { if (!ok) throw new Error('the archiving failed'); }), { saveFirst }).then(() => { out.answer = 'archived'; }, e => { out.answer = e.message; });
  return out;
};
for (const [what, fails] of [['lands', false], ['fails', true]] as [string, boolean][]) {
  await inWorld(async v => {
    const r = rowFields(v);
    v.pause();
    r.write('comment:new', 'important'); r.send('comment:new');
    r.write('item:new', 'half written');
    eq(pendingSaves.isClosing('P', 'a'), false, `N10 ${what}: CONTROL: a text on its way does not close the card`);
    const out = archive(v);
    await v.settleDown();
    eq([v.log, out.answer, pendingSaves.isClosing('P', 'a'), pendingSaves.isClosing('P', 'b')], [[], 'waiting', true, false], `N10 ${what}: nothing is sent while the text waits, and the card is closed`);
    if (fails) v.failNext();
    await v.release(); await v.settleDown();
    if (fails) eq([v.log, out.answer, 'a' in v.file.cards, r.unsaved().sort()], [['500 a'], t('error.archiveTextFailed'), true, ['half written', 'important']], 'N10 fails: no archiving is sent, and the texts stay');
    else eq([v.log, out.answer, getRows(at('a'))], [['200 a comment', '200 a archived'], 'archived', {}], 'N10 lands: the text first, then the archiving, and then what was unsent is thrown away');
    eq(pendingSaves.isClosing('P', 'a'), false, `N10 ${what}: the card is open again`);
  });
}
// N11: the archiving itself waits in the pause, with nothing ahead of it: the card is
// closed then too. A text written anyway (another tab) is not thrown away.
await inWorld(async v => {
  const r = rowFields(v);
  r.write('comment:new', 'seen'); r.write('item:new', 'seen item');
  v.pause();
  const out = archive(v);
  await v.settleDown();
  eq(pendingSaves.isClosing('P', 'a'), true, 'N11: closed while the archiving waits');
  r.write('comment:new', 'written afterwards'); r.pencil('item:k1', 'x'); r.write('item:k1', 'also afterwards');
  await v.release(); await v.settleDown();
  eq([out.answer, r.unsaved().sort()], ['archived', ['also afterwards', 'written afterwards']], 'N11: only what existed at the answer is thrown away');
});
// The draft goes away when the operation has landed, never before. And the queue tells
// which one waits.
await inWorld(async () => {
  saveDraft(at('a'), { title: 'ta' }, { title: { from: 'ta', value: 'my title' } });
  const kinds: any[] = [];
  const error = closeCard('P', 'a', async () => { kinds.push(pendingSaves.closingOf('P', 'a')); throw new Error('disk full'); });
  await error.catch(() => {});
  eq(readDraft(at('a'))?.title, 'my title', 'closeCard: if the deletion fails the draft stays');
  await closeCard('P', 'a', async () => { kinds.push(pendingSaves.closingOf('P', 'a')); }, { saveFirst: async () => {} });
  eq([readDraft(at('a')), kinds, pendingSaves.closingOf('P', 'a')], [null, ['delete', 'archive'], null], 'closeCard: when it has landed the draft is gone, and the operation could be read from the queue');
});
eq(onlyUnseen({ a: { slot: 'item:new', text: '1' }, b: { slot: 'item:new', text: '2' }, c: { slot: 'item:new', text: '3' } }, { a: { slot: 'item:new', text: '1' }, b: { slot: 'item:new', text: 'other' } }), { b: { slot: 'item:new', text: '2' }, c: { slot: 'item:new', text: '3' } }, 'onlyUnseen: the same id with a new text has not been seen');
// N12: a waiting title that fails stops it too, and the message does not claim that it was
// a comment. It can fail while the panel's own save goes first.
for (const failsFirst of [false, true]) {
  await inWorld(async v => {
    v.openCard('a'); v.write('title', 'my title');
    v.pause(); v.save();
    const out = archive(v, failsFirst ? () => new Promise<void>(finish => { const off = pendingSaves.subscribe(() => { if (!Object.keys(pendingSaves.pendingEdits('P', 'a')).length) { off(); finish(); } }); }) : undefined);
    v.file.cards.a.title = 'the agent\'s title'; v.file.m += 10;
    await v.release(); await v.settleDown();
    eq([v.log, out.answer, v.file.cards.a?.title], [['409 a'], t('error.archiveSaveFailed'), 'the agent\'s title'], `N12${failsFirst ? ', during save first' : ''}: the title clashed, the card is not archived`);
  });
}
await inWorld(async v => {
  v.pause();
  v.item('a', { itemKey: nk('q1'), itemDone: true });
  const out = archive(v);
  v.failNext(); await v.release(); await v.settleDown();
  eq([out.answer, 'a' in v.file.cards], [t('error.archiveSaveFailed'), true], 'N12: a tick that fails stops it, with the same message');
}, { rich: true });
// An earlier error on the card does not stop the archiving, and an archiving that fails
// does not touch the text.
await inWorld(async v => {
  const r = rowFields(v), error: any[] = [];
  v.failNext(); r.write('comment:new', 'failed before'); r.send('comment:new'); await v.settleDown();
  pendingSaves.onFailed(ev => error.push(ev.message));
  const answer = await closeCard('P', 'a', () => Promise.reject(new Error('disk full'))).then(() => 'archived', e => e.message);
  eq([answer, r.unsaved(), pendingSaves.isClosing('P', 'a'), error, [...pendingSaves.failedIds('P')]], ['disk full', ['failed before'], false, ['disk full'], ['a']], 'N10: the archiving is tried; when it fails the text stays, the card is open, and a panel that was opened again is told');
});
// A locked row takes nothing: the text stays in its field.
await inWorld(async v => {
  const r = rowFields(v), k = nk('q1');
  v.pause();
  r.pencil(`item:${k}`, 'q1'); r.write(`item:${k}`, 'q1 corrected');
  v.item('a', { itemKey: k, item: 'another' });
  eq([r.send(`item:${k}`), r.fields(`item:${k}`), r.loose()], [false, 'q1 corrected', []], 'locked row: not sent, and the text stays in the field');
  await v.release();
  eq(r.loose().map(e => [e.text, e.why]), [['q1 corrected', 'rowGone']], 'locked row: when the row has got a new key the text is shown in the box');
}, { rich: true });
// N6: which rows are locked.
{
  pendingSaves.__resetForTest();
  const p = (key: string, text: string) => ({ key, text, done: false, depth: 0, row: null });
  const card = { id: 'a', title: 't', description: 'd', markdown: null, checklist: [p('k1', 'one'), p('k2', 'same'), p('k3', 'same'), p('k4', 'four')],
    comments: [{ key: 'c1', at: '', author: 'human', text: 'x' }, { key: 'c2', at: '', author: 'human', text: 'y' }] };
  const locked = (...writes: any[]) => {
    const t = writes.map(s => pendingSaves.begin('P', 'a', s));
    const k: any = pendingSaves.overlayCard(card, 'P');
    const out = [...k.checklist, ...k.comments].filter((r: any) => r.pending && !r.key.startsWith('pending-')).map((r: any) => r.key);
    for (const x of t) pendingSaves.settle(x, true, null);
    return out;
  };
  eq(locked({ item: { itemKey: 'k1', item: 'new' } }), ['k1', 'k2', 'k3'], 'N6: a changed item is locked, and both twins, but not the other rows');
  eq(locked({ item: { itemKey: 'k1', itemDone: true } }), [], 'N6: a tick locks nothing');
  eq([locked({ item: { item: 'new' } }), locked({ item: { deleteItem: 'k1' } })], [['k2', 'k3'], ['k2', 'k3']], 'N6: a new and a removed item lock the twins');
  eq(locked({ item: { item: 'four' } }), ['k2', 'k3', 'k4'], 'N6: if the row becomes a twin of what is on its way it is locked');
  for (const [inFile, written] of [['Tom > Jerry & co', 'Tom > Jerry & co'], ['Tom &gt; Jerry &amp; co', 'Tom > Jerry & co'], ['&#45; [ ] x', '- [ ] x'], ['a  b', 'a b'], ['<strong>x</strong>', '<b>x</b>'], ['x &#99999999; y', 'x &#99999999; y'], ['&#1114112;', '&#1114112;']]) {
    const t = pendingSaves.begin('P', 'a', { item: { item: written } });
    const k: any = pendingSaves.overlayCard({ ...card, checklist: [p('k1', inFile)] }, 'P');
    eq(k.checklist.map((x: any) => !!x.pending), [true, true], `N6: "${inFile}" in the file is a twin of "${written}" on its way`);
    pendingSaves.settle(t, true, null);
  }
  eq(locked({ item: { deleteItem: 'k2' } }), ['k3'], 'N6: if one twin is removed the other is locked, the file has both');
  eq([locked({ updates: { description: 'new text' } }), locked({ updates: { markdown: 'new' } }), locked({ updates: { title: 'new' } })], [['k2', 'k3'], ['k2', 'k3'], []], 'N6: the whole text on its way locks the twins, the title locks nothing');
  eq([locked({ item: { comment: 'new', commentKey: 'c1' } }), locked({ item: { comment: 'new' } }), locked({ item: { deleteComment: 'c1' } })], [['c1'], [], []], 'N6: a changed comment is locked, and a comment locks no items');
  eq(card.checklist.some((x: any) => x.pending), false, 'N6: the file\'s card is not touched');
}

// Random sequences for the texts in the row fields: the real store, queue and saver, against
// a server that refuses, lands without an answer or is changed by others, and a page that
// is reloaded. A text goes away in two ways only: its write was confirmed, or the user threw
// it away. The texts are few, so that the same ones meet, and some differ only in a tag.
// WAHSS_SEQUENCES=100000 runs more.
{
  const SEQUENCES = Number(process.env.WAHSS_SEQUENCES || 10_000), W = ['Fix `<title>`', 'Fix `<head>`', 'Fix', 'the one'];
  const own = (text: string) => sanitizeHtml(text);
  let seed = 5, confirmed = 0, unanswered = 0, told = 0, thrown = 0;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pick = <T>(a: T[]): T => a[Math.floor(random() * a.length)];
  const wrong = new Map<string, string>();
  type Row = { key: string; text: string };
  for (let run = 0; run < SEQUENCES; run++) {
    pendingSaves.__resetForTest();
    pendingSaves.__setIoForTest({ release: () => {}, refresh: () => {} });
    installStorage();
    const kind: Kind = run % 2 ? 'comment' : 'item', list = kind === 'item' ? 'checklist' : 'comments', at = cardKey('P', 'a');
    let n = 0, page = 0;
    let file: Row[] = [{ key: 'k0', text: 'the one' }];
    const read = (): any => ({ mtime: 1, columns: [{ cards: [{ id: 'a', [list]: file.map(x => ({ ...x })) }] }] });
    let board = read();
    let out: { change: any; page: number; ok: (a: any) => void; no: (e: any) => void }[] = [];
    // Every text by its entry. `ids` follows it when it is sent again.
    const kept = new Map<string, string>(), sequence: string[] = [];
    const load = () => {
      const mine = ++page;
      return createCardSaver({
        project: 'P', board: () => board, getBoard: () => (mine === page ? Promise.resolve(read()) : new Promise(() => {})),
        patchCard: (_p, _c, change) => new Promise((ok, no) => { out.push({ change, page: mine, ok, no }); }),
        setBoard: next => { if (mine === page) board = next(board); },
      });
    };
    let saver = load();
    const card = () => pendingSaves.overlayCard(board.columns[0].cards[0], 'P');
    const loose = () => looseTexts(getRows(at), pendingSaves.pendingTexts('P', 'a'), card(), { fields: [kind] });
    const post = (id: string, to: Slot) => {
      const e = getRows(at)[id];
      if (!e || !sendable(to, card())) return;
      const fresh = newTextId(), mine = page;
      updateRows(at, x => send(x, id, fresh, to));
      kept.delete(id); kept.set(fresh, e.text);
      saver.item('a', toChange(to, e.text), { textId: fresh }).then(() => { if (mine === page) { confirmed++; kept.delete(fresh); } }, () => {});
    };
    const apply = (c: any): boolean => {
      const text = c.item ?? c.comment, key = c.itemKey ?? c.commentKey;
      if (key && !file.some(x => x.key === key)) return false;
      const row = { key: `k${++n}`, text: own(text) };
      file = key ? file.map(x => (x.key === key ? row : x)) : [...file, row];
      return true;
    };
    for (let k = 0; k < 9; k++) {
      const op = pick(['new', 'new', 'change', 'ok', 'ok', 'refuse', 'unanswered', 'again', 'again', 'discard', 'other+', 'other-', 'reload']);
      sequence.push(op);
      if (op === 'new') { const slot = `${kind}:new`, text = pick(W); updateRows(at, x => write(x, slot, text)); post(slot, slot); }
      else if (op === 'change') {
        const row: any = pick(card()[list] as any[]);
        if (!row || row.pending) continue;
        const slot = `${kind}:${row.key}`, text = pick(W);
        updateRows(at, x => write(open(x, slot, row.text), slot, text)); post(slot, slot);
      } else if (op === 'ok' || op === 'refuse' || op === 'unanswered') {
        await Promise.resolve();
        const w = out.shift();
        if (!w) continue;
        const done = op !== 'refuse' && apply(w.change);
        if (done && op === 'unanswered') unanswered++;
        if (w.page === page) { if (done && op === 'ok') w.ok({ card: read().columns[0].cards[0], mtime: 1 }); else w.no(new Error('x')); }
        for (let i = 0; i < 8; i++) await Promise.resolve();
      } else if (op === 'again' || op === 'discard') {
        const e = pick(loose());
        if (!e) continue;
        if (op === 'again') { if (e.to) post(e.id, e.to); } else { updateRows(at, x => drop(x, e.id)); kept.delete(e.id); thrown++; }
      } else if (op === 'other+') file = [...file, { key: `k${++n}`, text: own(pick(W)) }];
      else if (op === 'other-') file = file.slice(1);
      else { pendingSaves.__resetForTest(); board = read(); saver = load(); }
      const rows = getRows(at);
      for (const [id, text] of kept) if (rows[id]?.text !== text) { if (!wrong.has('a text is gone')) wrong.set('a text is gone', `${run}: ${sequence.join(' > ')}: ${text}`); }
      // What the box tells is true: the board has a row with exactly the text.
      for (const e of loose()) {
        const has = board.columns[0].cards[0][list].some((x: Row) => x.text === own(e.text));
        if (e.same) told++;
        if (e.same && !has) wrong.set('told of a row that is not there', `${run}: ${sequence.join(' > ')}: ${e.text}`);
      }
    }
  }
  pendingSaves.__resetForTest();
  eq([...wrong], [], `row fields, random: no text goes away by itself in ${SEQUENCES} sequences`);
  truthy([confirmed, unanswered, told, thrown].every(x => x > SEQUENCES / 10), `row fields, random: the sequences do save, lose answers, tell and throw away (${confirmed}, ${unanswered}, ${told}, ${thrown})`);
}

// The rules for comments (lib/comments.ts).
{
  const names = readTeam([{ id: 'code', kind: 'agent', name: 'Robo' }]);
  eq([authorOf(names, 'human'), authorOf(names, 'code'), authorOf(names, 'chat'), authorOf(names, 'terminal'), authorOf(names, 'cowork'), authorOf(names, 'anna')],
    [{ icon: 'user', name: t('comments.you') }, { icon: 'bot', name: 'Robo' }, { icon: 'message-circle', name: 'Chat' }, { icon: 'terminal', name: 'Terminal' }, { icon: null, name: 'Cowork' }, { icon: null, name: 'anna' }],
    'comment: you, the agent with its name, the terminal, and an unknown id as it is');
  const who = (raw: unknown, id = 'human') => { const a = authorOf(readTeam(raw), id); return [a.icon, a.name]; };
  const kim = { id: 'kim', kind: 'person', name: 'Kim' };
  eq([who([{ id: 'human', kind: 'person', name: 'Robin' }]), who([kim]), who([{ id: 'codex', kind: 'agent', name: 'Codex' }]), who([kim], 'kim')],
    [['user', 'Robin'], ['user', 'Människa'], ['user', 'Du'], ['user', 'Kim']], 'comment: human has the name, and is only You when the project has one person');
  eq([who([], 'constructor'), who([], '__proto__')], [[null, 'constructor'], [null, '__proto__']], 'comment: a word that an object has is only text');
  eq([shortTime('2026-12-24 09:00'), shortTime('2026-12-24 09:00:30+01:00'), shortTime('2026-12-24T09:00Z'), shortTime('yesterday'), shortTime('')], ['2026-12-24 09:00', '2026-12-24 09:00', '2026-12-24 09:00', 'yesterday', ''], 'comment: the time as it is, without seconds and zone, nothing is converted');
  eq([oneLine('  line one\nline two\r\nthree  '), NEWEST], ['line one<br>line two<br>three', 5], 'comment: a comment is one line in the file, and five are shown first');
  eq(editableComment('<strong>bold</strong><br>line'), '<strong>bold</strong><br>line', 'comment: a text with formatting is edited as it is');
  // The row fields (lib/rowEdits.ts): each text is an entry of its own.
  const none = new Set<string>();
  let r: Rows = write({}, 'comment:new', 'half');
  eq([r, hasUnsent(r, none), toChange('comment:new', 'half')], [{ 'comment:new': { slot: 'comment:new', text: 'half' } }, true, { comment: 'half' }], 'row fields: text in the field for a new comment is an entry, and unsaved');
  eq([write(r, 'comment:new', ''), hasUnsent(write({}, 'comment:new', '  '), none)], [{}, false], 'row fields: an emptied field for a new row is no entry, and spaces are not unsaved');
  r = send(r, 'comment:new', 's1', 'comment:new');
  eq([r, hasUnsent(r, new Set(['s1'])), hasUnsent(r, none)], [{ s1: { slot: 'comment:new', text: 'half' } }, false, true], 'row fields: a sent text has an id of its own and the field is empty; it is only unsaved when it is not on its way');
  const e = write(open({}, 'item:k1', 'the one'), 'item:k1', 'the one, corrected');
  eq([hasUnsent(open({}, 'item:k1', 'the one'), none), hasUnsent(e, none), hasUnsent(write(e, 'item:k1', ''), none)], [false, true, true], 'row fields: an opened field without a change is not unsaved, a changed or emptied one is');
  eq([send(e, 'item:k1', 's2', 'item:k1'), send(e, 'item:k1', 's2', 'item:new')], [{ s2: { slot: 'item:k1', text: 'the one, corrected', from: 'the one' } }, { s2: { slot: 'item:new', text: 'the one, corrected' } }], 'row fields: a sent change has its starting value, a text that becomes a new row does not');
  eq([toChange('item:k1', ' the one '), toChange('comment:c', 'line 1\nline 2')], [{ itemKey: 'k1', item: 'the one' }, { commentKey: 'c', comment: 'line 1<br>line 2' }], 'row fields: a change is sent with the key of the row');
  eq([slotKind('comment:c'), slotKind('item:new'), slotKey('item:new'), slotKey('item:k1')], ['comment', 'item', null, 'k1'], 'row fields: the kind and the key of the slot');
  eq([drop(e, 'item:k1'), onlyOnWay({ ...e, ...r }, new Set(['s1']))], [{}, r], 'row fields: discard drops the entry, and what is on its way is not touched');
  const card = { checklist: [{ key: 'k1' }, { key: 'k2', pending: true }], comments: [] };
  eq([sendable('item:k1', card), sendable('item:k2', card), sendable('item:k9', card), sendable('item:new', card)], [true, false, false, true], 'row fields: a locked row and a row that does not exist take nothing');
  {
    const has = (text: string, row: any, slot = 'comment:new') => inFile(slot, text, { comments: [row], checklist: [row] });
    eq([has('a < b\nc', { key: 'c', text: 'a &lt; b<br>c' }), has('**b** <b>x</b>', { key: 'c', text: '**b** <strong>x</strong>' }, 'item:new'), has('hello', { key: 'c', text: 'hello', pending: true })], [true, true, false], 'same text: compared as the server writes it, and not with a row that waits');
    eq([has('Fix `<title>`', { key: 'c', text: 'Fix `&lt;head&gt;`' }), has('Fix `<title>`', { key: 'c', text: 'Fix ``' }), has('hello', { key: 'c', text: 'Hello' }), has('<b>x</b>', { key: 'c', text: 'x' }), has('<table>', { key: 'c', text: '' }), has(' ', { key: 'c', text: '' })],
      [false, false, false, false, false, false], 'same text: no text that differs, in its tags either');
    const sent: Rows = { s: { slot: 'item:k9', text: 'hello', from: 'hell' } };
    eq(looseTexts(sent, none, { checklist: [{ key: 'k1', text: 'hello' }] }, { fields: ['item'] }).map(x => [x.same, x.to]), [[true, 'item:new']], 'same text: a changed row that landed without an answer has a new key; the text is kept and can be saved as new');
    eq(looseTexts(sent, none, { checklist: [] }, { fields: ['item'] })[0].same, false, 'same text: not when the row is no longer there');
    eq(looseTexts(sent, none, { checklist: [{ key: 'k9', text: 'hell' }, { key: 'k1', text: 'hello' }] }, { fields: ['item'] }).map(x => [x.same, x.to]), [[false, 'item:k9']], 'same text: not for a change of a row that still has its old text, whatever another row says');
    eq(has('<a href="https://e.org">l</a>', { key: 'c', text: 'l (https://e.org)' }), true, 'same text: a link is compared as the server writes it');
  }
  const shownIn = (rows: Rows, options: any, onWay = none) => looseTexts(rows, onWay, card, options).map(x => [x.id, x.why, x.to]);
  const both = { fields: ['comment', 'item'] };
  eq([shownIn(e, both), shownIn(r, both), shownIn(r, both, new Set(['s1']))], [[], [['s1', 'unsaved', 'comment:new']], []], 'the box: not a text with a field or on its way, but one that has neither');
  eq([shownIn({ s3: { slot: 'item:k1', text: 'x', from: 'the one' } }, both), shownIn({ s3: { slot: 'item:k9', text: 'x', from: 'y' } }, both), shownIn({ 'item:k9': { slot: 'item:k9', text: 'x', from: 'y' } }, both)], [[['s3', 'unsaved', 'item:k1']], [['s3', 'unsaved', 'item:new']], [['item:k9', 'rowGone', 'item:new']]], 'the box: if the row exists the text can be sent there again, otherwise as a new one');
  eq([shownIn({ ...e, ...write({}, 'item:new', 'new') }, { fields: ['comment'], markdown: true }), shownIn(e, { fields: [] }), shownIn(r, { ...both, gone: true })], [[['item:k1', 'markdown', null], ['item:new', 'markdown', null]], [['item:k1', 'unsaved', null]], [['s1', 'unsaved', null]]], 'the box: on a Markdown card, in a locked column and on a card that is gone the text can only be thrown away');
  // The storage (lib/rowStore.ts).
  const store = installStorage();
  saveDraft('k1', { title: 'T' }, { title: { from: 'T', value: 'my title' } });
  updateRows('k1', x => write(x, 'comment:new', 'half written'));
  eq([getRows('k1'), getRows('k2'), readDraft('k1')?.title], [{ 'comment:new': { slot: 'comment:new', text: 'half written' } }, {}, 'my title'], 'row field storage: separate per card, beside the card\'s draft');
  eq(getRows('k1') === getRows('k1'), true, 'row field storage: unchanged storage gives the same object (useSyncExternalStore)');
  updateRows('k1', x => drop(x, 'comment:new'));
  eq([getRows('k1'), store.size, readDraft('k1')?.title], [{}, 1, 'my title'], 'row field storage: without entries it is removed, and the card\'s draft stays');
  store.set('wahss-rows:k3', '{broken');
  store.set('wahss-rows:k4', JSON.stringify({ 'comment:new': { text: 'old form', sent: true }, 'item:new': 7 }));
  eq([getRows('k3'), getRows('k4')], [{}, {}], 'row field storage: unreadable or of the old form gives no entries');
  // Storage that refuses: memory is used, also over what is stored.
  updateRows('k5', x => write(x, 'item:new', 'before'));
  const real = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k: string) => real.getItem(k), setItem: throws, removeItem: throws } as any;
  updateRows('k5', x => write(x, 'item:new', 'after'));
  eq(getRows('k5')['item:new'].text, 'after', 'row field storage: full, memory is used');
  updateRows('k5', x => drop(x, 'item:new'));
  eq(getRows('k5'), {}, 'row field storage: full, what was thrown away does not come back');
  globalThis.localStorage = { getItem: throws, setItem: throws, removeItem: throws } as any;
  updateRows('k6', x => write(x, 'item:new', 'without storage'));
  eq(getRows('k6')['item:new'].text, 'without storage', 'row field storage: no storage at all, memory is used');
  globalThis.localStorage = real;
  const zebra = { id: 'x', title: 'T', description: 'd', comments: [{ text: 'The zebra is <strong>done</strong>' }] };
  eq([cardMatchesFilters(zebra, { ...EMPTY_FILTERS, searchTerm: 'zebra' }), cardMatchesFilters(zebra, { ...EMPTY_FILTERS, searchTerm: 'giraffe' })], [true, false], 'the search: text in a comment is found');
}

// G1: the server gave out the lock but the answer never came. The save goes without, is
// refused because of the tab's own lock, gets it and lands, and holds it until it is done.
await inWorld(async v => {
  const released: string[] = [];
  pendingSaves.__setIoForTest({ release: async id => { released.push(id); return { status: 200 }; } });
  v.ownLock = 'lock-1';
  v.openCard('a'); v.write('title', 'my title');
  v.agent('b', 'title', 'by the agent');                       // a 409 and a retry too
  v.save({ lockId: Promise.resolve(null), relock: async () => 'lock-1' });
  await v.settleDown();
  eq([v.lock, v.log, v.outcome.a, released], [[null, 'lock-1', 'lock-1'], ['423 a', '409 a', '200 a title'], 'landed', ['lock-1']], 'G1: 423 without a lock, the lock is asked for again, the save lands and releases it');
  eq([v.saving, v.file.cards.b.title], [false, 'by the agent'], 'G1: "saving" is off, the agent\'s title stays');
});

// ── The text in its two forms, and the items of the checklist ── Card m is written in
// Markdown (with two items in the text), card a has its text on one line and a checklist.
const TEXT_M = 'line 1\n- [ ] p1\n- [ ] p2\nline 4';
{
  const MD = { title: 'T', description: 'preview', markdown: 'line 1\nline 2' };
  const EN = { title: 'T', description: 'd', markdown: null };
  eq([textField(EN, {}), textField(MD, {}), textField(MD, { description: { from: 'd', value: 'x' } }), textField(EN, { markdown: { from: 'line 1', value: 'x' } }),
    textField(MD, { description: { from: 'd', value: 'x' }, markdown: { from: 'line 1', value: 'y' } })],
  ['description', 'markdown', 'description', 'markdown', 'markdown'], 'textField: the card decides, a change that has begun comes first, and the whole text comes before the one-line text');
  // A change of the one-line text on a card that became Markdown: always a clash, also when
  // the preview happens to equal the starting value.
  const stranded = { description: { from: 'preview', value: 'my text' } };
  eq([Object.keys(unsaved(stranded, MD)), clashes(stranded, MD)], [['description'], ['description']], 'text that became Markdown: the one-line change is unsaved and a clash');
  eq(clashes({ description: { from: 'preview', value: 'preview' } }, MD), ['description'], 'text that became Markdown: a change equal to the preview clashes too, the field no longer exists');
  eq(clashes(stranded, { ...MD, markdown: null, description: 'preview' }), [], 'CONTROL: the same change on a one-line card is no clash');
  eq(keepMine(stranded, MD), { markdown: { from: 'line 1\nline 2', value: 'my text' } }, 'Keep mine on a text that became Markdown: the user\'s text moves to markdown, starting from the file\'s text');
  eq(clashes(keepMine(stranded, MD), MD), [], 'Keep mine on a text that became Markdown: the clash is solved');
  eq(keepMine({ ...stranded, markdown: { from: null, value: 'already' } }, MD), { markdown: { from: 'line 1\nline 2', value: 'already' } }, 'Keep mine: a change of the whole text that already exists is kept, the one-line change is dropped');
  eq(takeTheirs({ ...stranded, title: { from: 'T', value: 'Mine' } }, MD), { title: { from: 'T', value: 'Mine' } }, 'the other button: the one-line change is dropped, the title stays');
  // Two changes of the text are never sent together: `markdown` is the whole text.
  eq(Object.keys(unsaved({ description: { from: 'd', value: 'x' }, markdown: { from: '', value: 'whole' } }, EN)), ['markdown'], 'unsaved: a change of the whole text takes the place of the one-line change');
  // The other way: the Markdown card became one line.
  const whole = { markdown: { from: 'line 1\nline 2', value: 'my\ntext' } };
  eq([clashes(whole, EN), keepMine(whole, EN)], [['markdown'], { markdown: { from: '', value: 'my\ntext' } }], 'a Markdown card that became one line: a clash, and Keep mine writes the user\'s whole text');
  eq(toUpdates({ markdown: { from: 'a', value: '' } }), { markdown: '' }, 'toUpdates: a cleared Markdown text is sent as an empty string, not null');
  eq([isMarkdownCard(MD), isMarkdownCard(EN), isMarkdownCard({ title: 'x' }), isMarkdownCard(null)], [true, false, false, false], 'isMarkdownCard: only a card that has the whole text');
}
// The draft has the whole text only for a card that has one.
{
  const store = installStorage();
  saveDraft('md', { title: 'T', description: 'f', markdown: 'line 1' }, { markdown: { from: 'line 1', value: 'line 1\nline 2' } }, 1);
  eq([JSON.parse(store.get('wahss-draft:md')).markdown, JSON.parse(store.get('wahss-draft:md')).from], ['line 1\nline 2', { markdown: 'line 1' }], 'saveDraft: the whole text and its starting value in the draft of a Markdown card');
  eq(draftEdits(readDraft('md'), { title: 'T', description: 'f', markdown: 'line 1' }), { markdown: { from: 'line 1', value: 'line 1\nline 2' } }, 'draftEdits: the change of the whole text is read back');
  // An older draft, on a card that has become Markdown since.
  store.set('wahss-draft:old', JSON.stringify({ savedAt: 1, title: 'T', description: 'my old text', priority: '', type: '', assigned: '', size: '', planned: '' }));
  const g = draftEdits(readDraft('old'), { title: 'T', description: 'preview', markdown: 'line 1' });
  eq([g, clashes(g, { title: 'T', description: 'preview', markdown: 'line 1' })], [{ description: { from: null, value: 'my old text' } }, ['description']], 'an old draft on a card that became Markdown: the text is offered, as a clash');
}
// The overlay: what waits, on top of the card.
{
  pendingSaves.__resetForTest();
  const card = { id: 'm', title: 'tm', description: 'f', markdown: TEXT_M, checklist: [{ key: 'k-p1', text: 'p1', done: false, depth: 0, row: 1 }, { key: 'k-p2', text: 'p2', done: false, depth: 0, row: 2 }] };
  const en = { id: 'a', title: 'ta', description: 'da', markdown: null, checklist: [{ key: 'k-q1', text: 'q1', done: false, depth: 0, row: null }] };
  const t1 = pendingSaves.begin('P', 'm', { item: { itemKey: 'k-p1', itemDone: true } });
  const shownCard = pendingSaves.overlayCard(card, 'P');
  eq([shownCard.checklist.map((x: any) => x.done), shownCard.markdown], [[true, false], 'line 1\n- [x] p1\n- [ ] p2\nline 4'], 'overlay: a waiting tick is seen in the list AND on the item\'s line in the text');
  eq(card.markdown, TEXT_M, 'overlay: the file\'s card is not touched');
  pendingSaves.settle(t1, true, null);
  const t2 = pendingSaves.begin('P', 'a', { item: { item: 'new <item>' } });
  const t3 = pendingSaves.begin('P', 'a', { item: { itemKey: 'k-q1', item: 'q1 changed', itemDone: true } });
  eq(pendingSaves.overlayCard(en, 'P').checklist, [{ key: 'k-q1', text: 'q1 changed', done: true, depth: 0, row: null, pending: true }, { key: `pending-${t2}`, text: 'new &lt;item&gt;', done: false, depth: 0, row: null, pending: true }],
    'overlay: a new item is last, marked as waiting and with its text encoded, and a changed item shows its new text');
  const t4 = pendingSaves.begin('P', 'a', { item: { deleteItem: 'k-q1' } });
  eq(pendingSaves.overlayCard(en, 'P').checklist.map((x: any) => x.text), ['new &lt;item&gt;'], 'overlay: a removed item is not shown');
  for (const t of [t2, t3, t4]) pendingSaves.settle(t, true, null);
  // Comments: newest first, and a waiting new one is first, as the user's own.
  const thread = { id: 'a', title: 'ta', comments: [{ key: 'c2', at: '2026-12-24 10:00', author: 'code', text: 'second' }, { key: 'c1', at: '2026-12-23 09:00', author: 'human', text: 'first' }] };
  const k1 = pendingSaves.begin('P', 'a', { item: { comment: 'new <b>line</b><br>two' } });
  eq(pendingSaves.overlayCard(thread, 'P').comments.map((c: any) => [c.key, c.author, c.text, !!c.pending]),
    [[`pending-${k1}`, 'human', 'new &lt;b&gt;line&lt;/b&gt;<br>two', true], ['c2', 'code', 'second', false], ['c1', 'human', 'first', false]],
    'overlay: a waiting new comment is first, as the user\'s own, with the text encoded and the line break kept');
  const k2 = pendingSaves.begin('P', 'a', { item: { comment: 'second, changed', commentKey: 'c2' } });
  const k3 = pendingSaves.begin('P', 'a', { item: { deleteComment: 'c1' } });
  eq(pendingSaves.overlayCard(thread, 'P').comments.map((c: any) => c.text), ['new &lt;b&gt;line&lt;/b&gt;<br>two', 'second, changed'], 'overlay: a changed comment shows its new text, and a removed one is not shown');
  eq(thread.comments.length, 2, 'overlay: the file\'s comments are not touched');
  for (const t of [k1, k2, k3]) pendingSaves.settle(t, true, null);
  const t5 = pendingSaves.begin('P', 'm', { updates: { markdown: 'new text' } });
  eq(pendingSaves.overlayCard(card, 'P').markdown, 'new text', 'overlay: a waiting change of the whole text is shown');
  pendingSaves.settle(t5, true, null);
  const t6 = pendingSaves.begin('P', 'm', { updates: { markdown: '' } });
  eq(pendingSaves.overlayCard(card, 'P').markdown, null, 'overlay: a cleared text is no Markdown text');
  pendingSaves.settle(t6, true, null);
  pendingSaves.__resetForTest();
}
// Which 409s are retried (api.ts): only an old reading.
await withPausedServer(async () => {
  const real = globalThis.fetch;
  const answer: [number, any][] = [];
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: any, o: any) => { bodies.push(JSON.parse(o.body)); const [status, body] = answer.shift()!; return new Response(JSON.stringify(body), { status }); }) as any;
  let calls = 0;
  const hook = async () => { calls++; return { mtime: 7, body: { markdownKey: 'fresh' } }; };
  answer.push([409, { error: 'the item is gone', code: 'item-unknown' }]);
  let error: any = null;
  try { await patchCard('Q', 'A', { itemKey: 'k', itemDone: true }, null, false, hook); } catch (e) { error = e; }
  eq([error?.status, calls, bodies.length], [409, 0, 1], 'retry: a 409 that is not an old reading (the item is gone) is not retried');
  answer.push([409, { error: 'the text has changed', code: 'markdown-changed' }], [200, { card: {}, mtime: 8 }]);
  await patchCard('Q', 'A', { markdown: 'x', markdownKey: 'old', mtime: 1 }, null, false, hook);
  eq([calls, bodies[2]], [1, { markdown: 'x', markdownKey: 'fresh', mtime: 7 }], 'retry: a changed text is retried, with the mtime AND the key of the text from the hook\'s reading');
  answer.push([409, { error: 'x', diskMtime: 5 }], [200, { card: {}, mtime: 9 }]);
  await patchCard('Q', 'A', { title: 't', mtime: 1 }, null, false, async () => 6);
  eq(bodies[4], { title: 't', mtime: 6 }, 'retry: a hook that only gives an mtime works too');
  // A write without a hook. Without an mtime the server worked it out from the file, and nothing was
  // saved, so it is sent once more.
  const attempts = async (updates: Record<string, unknown>, ...answers: [number, any][]) => {
    bodies.length = answer.length = 0;
    answer.push(...answers);
    const status = await patchCard('Q', 'A', updates, null).then(() => 200, (e: any) => e.status);
    return [status, bodies.length];
  };
  const [stale, saved]: [number, any][] = [[409, { error: 'x', diskMtime: 5 }], [200, { card: {}, mtime: 9 }]];
  eq(await attempts({ itemKey: 'k', itemDone: true }, stale, saved), [200, 2], 'retry: a write without an mtime is sent again when the file was saved meanwhile');
  eq(await attempts({ itemKey: 'k', itemDone: true }, stale, stale, saved), [409, 2], 'retry: ...but only once');
  eq(await attempts({ itemKey: 'k', itemDone: true }, [409, { error: 'x', code: 'item-unknown' }], saved), [409, 1], 'retry: ...and not when the item is gone');
  eq(await attempts({ title: 't', mtime: 1 }, stale, saved), [409, 1], 'retry: a write with an mtime goes to the user');
  globalThis.fetch = real;
});

// The whole text is saved with the key from the reading.
await inWorld(async v => {
  v.openCard('m'); v.write('markdown', `${TEXT_M}\nnew line`);
  eq(v.save(), 'sent', 'markdown: the save is sent');
  await v.settleDown();
  eq([v.log, v.outcome.m, v.file.cards.m.markdown], [['200 m markdown'], 'landed', `${TEXT_M}\nnew line`], 'markdown: the whole text lands, the key from the board\'s card came along');
}, { rich: true });
// An agent ticks while the user changes the text: a clash in the text, nothing is written.
await inWorld(async v => {
  v.openCard('m'); v.write('markdown', 'MY TEXT');
  v.agentTicks('m', nk('p1'), true);
  eq(v.save(), 'sent', 'markdown/agent ticks: the board has not been read again, so the check lets it through');
  await v.settleDown();
  eq([v.log, v.outcome.m, v.clash(), v.file.cards.m.markdown], [['409 m'], 'clash', ['markdown'], 'line 1\n- [x] p1\n- [ ] p2\nline 4'], 'markdown/agent ticks: 409, the comparison gives a clash in the text, and the agent\'s tick stays');
  v.keepMine();
  eq(v.save(), 'sent', 'markdown/agent ticks: Keep mine passes the check');
  await v.settleDown();
  eq([v.log, v.file.cards.m.markdown], [['409 m', '200 m markdown'], 'MY TEXT'], 'markdown/agent ticks: Keep mine writes the user\'s text');
}, { rich: true });
// An agent writes on another card: the retry carries the key of the fresh reading.
await inWorld(async v => {
  v.openCard('m'); v.write('markdown', 'MY TEXT');
  v.agent('b', 'title', 'the agent\'s b');
  v.save(); await v.settleDown();
  eq([v.log, v.file.cards.m.markdown, v.file.cards.b.title], [['409 m', '200 m markdown'], 'MY TEXT', 'the agent\'s b'], 'markdown/another card: the retry lands');
}, { rich: true });
// The user's own click waits in a pause, and they change and save the text in the same
// pause. The card showed the click in the text too, so the change starts from that, and
// when the click has landed the file has exactly that text.
await inWorld(async v => {
  v.pause();
  v.item('m', { itemKey: nk('p1'), itemDone: true });
  await v.settleDown();
  const withTick = 'line 1\n- [x] p1\n- [ ] p2\nline 4';
  eq([v.card('m')!.markdown, v.card('m')!.checklist[0].done, v.file.cards.m.markdown], [withTick, true, TEXT_M], 'click in a pause: the card shows the tick, in the list and in the text, while the file waits');
  v.openCard('m'); v.write('markdown', `${withTick}\nnew line`);
  eq(v.panel!.edits.markdown.from, withTick, 'click in a pause: the change of the text starts from the text with the user\'s own click');
  eq(v.save(), 'sent', 'click in a pause: the change of the text is queued behind the click');
  await v.release();
  eq([v.log, v.outcome.m, v.file.cards.m.markdown], [['200 m item', '409 m', '200 m markdown'], 'landed', `${withTick}\nnew line`],
    'click in a pause: the click lands, the text gets 409, is compared with the reading after the click and lands, no clash with itself');
}, { rich: true });
// An item is sent without an mtime. The board keeps its old one and reads again: otherwise
// the next save would go out with a fresh mtime compared with an old text.
await inWorld(async v => {
  v.agent('b', 'title', 'the agent\'s b');
  v.holdGet(0);
  v.item('a', { itemKey: nk('q1'), itemDone: true });
  await v.settleDown();
  eq([v.log, v.card('a')!.checklist[0].done, v.board.mtime, v.card('b')!.title], [['200 a item'], true, 1000, 'tb'], 'item: lands without mtime, and the board keeps its old mtime');
  await v.releaseAllGets();
  eq([v.board.mtime, v.card('b')!.title], [v.file.m, 'the agent\'s b'], 'item: the board is read again afterwards');
}, { rich: true });
// An item that is gone: 409, no retry, the board is read again.
await inWorld(async v => {
  v.file.cards.a.checklist[0].text = 'another'; v.file.m += 10;
  const error: any[] = [];
  pendingSaves.onFailed(ev => error.push([ev.cardId, ev.status]));
  v.item('a', { itemKey: nk('q1'), itemDone: true });
  await v.settleDown();
  eq([v.log, v.outcome['a:item'], error, v.board.mtime, [...pendingSaves.failedIds('P')]], [['409 a item'], 'failed 409', [['a', 409]], v.file.m, ['a']], 'item gone: 409 once, the listeners are told, the board is read again and the card is marked');
}, { rich: true });
// The write of an item does not lend its mtime: the server never compared it with the file.
// The save behind it in the same pause gets its own 409 and compares itself.
await inWorld(async v => {
  v.openCard('b'); v.write('title', 'my b');
  v.pause();
  v.item('a', { itemKey: nk('q1'), itemDone: true });
  eq(v.save(), 'sent', 'item before a save: both are queued');
  await v.settleDown();                               // the item has met the pause and waits
  v.agent('b', 'title', 'the agent\'s b');
  await v.release();
  eq([v.log, v.outcome.b, v.file.cards.b.title], [['200 a item', '409 b'], 'clash', 'the agent\'s b'], 'item before a save: the save does not borrow the item\'s mtime, the agent\'s title is not overwritten');
}, { rich: true });
// The card with one line becomes Markdown while the user has unsaved text.
await inWorld(async v => {
  v.openCard('a'); v.write('description', 'my text');
  v.agent('a', 'markdown', 'agent line 1\nagent line 2');
  v.poll();
  eq([v.clash(), v.save(), v.log], [['description'], 'check', []], 'became Markdown: a clash in the text, and Save sends nothing');
  v.keepMine();
  eq(v.panel!.edits, { markdown: { from: 'agent line 1\nagent line 2', value: 'my text' } }, 'became Markdown: Keep mine moves the text to markdown');
  v.save(); await v.settleDown();
  eq([v.log, v.file.cards.a.markdown], [['200 a markdown'], 'my text'], 'became Markdown: the user\'s text is written as the whole text');
}, { rich: true });
// The Markdown card becomes one line while the user changes the text.
await inWorld(async v => {
  v.openCard('m'); v.write('markdown', 'MY\nTEXT');
  Object.assign(v.file.cards.m, { markdown: null, description: 'one line', checklist: [] }); v.file.m += 10;
  v.poll();
  eq([v.clash(), v.save()], [['markdown'], 'check'], 'became one line: a clash in the text');
  v.keepMine();
  v.save(); await v.settleDown();
  eq([v.log, v.file.cards.m.markdown], [['200 m markdown'], 'MY\nTEXT'], 'became one line: Keep mine writes the user\'s whole text');
}, { rich: true });

// ── The random test: the model and the real modules ── Random sequences of everything that
// the user, an agent, a pause and a reload can do. Cards disappear from the file, saves
// fail, and a new board is drawn at once, soon, or several steps later. Three things must
// never be broken:
// 1. A value from an agent that the user has never seen is never overwritten.
// 2. Text that the user has written and not thrown away is always somewhere: in the panel,
//   in a draft or in a waiting save. (If the card is archived or deleted the text goes with
//   it.)
// 3. What was just written in a field is what the field shows. Also: the user's own save
//   never gives a clash, and "saving" always goes off when nothing is on its way. The seed
//   is fixed.
{
  const CARDS = ['a', 'b', 'c'], IDS = [...CARDS, 'm'];
  // The text is `markdown` on the Markdown card m, `description` on the others.
  const fields = (id: string) => (id === 'm' ? ['title', 'markdown'] : ['title', 'description']);
  // A text with boxes, so that the clicks have something to hit all the way.
  const text = (id: string, f: string, mark: string) => (f === 'markdown' ? `${mark}\n- [ ] p1\n- [ ] p2` : mark);
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pick = <T>(a: T[]): T => a[Math.floor(random() * a.length)];
  const violations = new Map<string, string>();
  let writes = 0, clashCount = 0, steps = 0, archivedCount = 0, closedCount = 0;
  const SEQUENCES = Number(process.env.WAHSS_RANDOM_N || 5000);
  for (let run = 0; run < SEQUENCES; run++) {
    seed = (Math.imul(run + 1, 2654435761) >>> 1) % 2147483646 + 1;
    for (let i = 0; i < 5; i++) random();
    const v = await newWorld(CARDS, { rich: true });
    v.drawWhen(() => pick(['now', 'soon', 'soon', 'later']));
    let n = 0;
    const sequence: string[] = [];
    const error = (what: string) => { if (!violations.has(what)) violations.set(what, `sequence ${run}: ${sequence.join(' > ')}`); };
    const seen: Record<string, Set<string>> = {}, mine: Record<string, string> = {}, byAgent = new Set<string>();
    const writtenBack = new Set<string>();             // values written BACK (card + field + value)
    const rowTexts = new Map<string, string>();    // text written in a row field and not thrown away → the card
    // A Markdown card has no fields for the checklist: the boxes are in the text.
    const kinds = (id: string): Kind[] => (id === 'm' ? ['comment'] : ['comment', 'item']);
    const unsaved = (id: string) => Object.entries(getRows(at(id))).filter(([i]) => !pendingSaves.pendingTexts('P', id).has(i));
    for (const i of IDS) for (const f of fields(i)) seen[i + f] = new Set([v.file.cards[i][f]]);
    v.events.normalize = value => value + (random() < 0.3 ? '~' : '');
    v.events.written = (id, f, older, fresh) => {
      writes++;
      if (byAgent.has(older) && older !== fresh && !seen[id + f].has(older)) error('wrote over an agent\'s value that the user has never seen');
      if (!fresh.startsWith('u') && !writtenBack.has(id + f + fresh)) error('sent a value that the user did not write');
      if (mine[id + f] === fresh) delete mine[id + f];
      seen[id + f].add(fresh);                     // the user has seen what they wrote
    };
    // What the user sees in an untouched field is the file's value on the drawn board.
    const lookNow = () => {
      if (!v.panel) return;
      const id = v.panel.id, c = v.card(id), s = v.shown();
      if (!c) return;
      // … and the text with their own waiting click in it: an agent that ticks the same box
      // writes exactly that text.
      for (const f of fields(id)) if (s[f] === (c[f] || '')) { seen[id + f].add(findCard(v.board.columns, id)![f]); seen[id + f].add(c[f] || ''); }
    };
    const typeIn = (f: string, value: string) => { v.write(f, value); if (v.shown()[f] !== value) error('what was just written is not shown in the field'); };
    // Archive and delete: the card's text goes with it when it lands. While they wait the
    // card is closed: the fields of the panel are off (`closed`), and the panel can stay
    // open or be opened again. What is thrown away is what existed when the user said yes.
    // Anything written afterwards would disappear without having been seen.
    const closed = () => !!v.panel && pendingSaves.isClosing('P', v.panel.id);
    const remove = (write: (id: string) => Promise<boolean>) => {
      const id = v.panel?.id ?? pick(IDS);
      if (!v.card(id)) return;
      if (v.panel && v.unsaved().length) return;      // the panel saves first (tested on its own)
      if (pendingSaves.isClosing('P', id)) return;
      v.writeDraft();
      if (v.panel && random() < 0.5) v.close();
      const seenRows = new Set([...rowTexts].filter(([, k]) => k === id).map(([x]) => x)), seenText = Object.fromEntries(fields(id).map(f => [f, mine[id + f]]));
      void closeCard('P', id, () => write(id).then(ok => { if (!ok) throw new Error('failed'); })).then(() => {
        archivedCount++;
        for (const f of fields(id)) { if (mine[id + f] !== undefined && mine[id + f] !== seenText[f]) error('text written while the card was closing disappeared with it'); delete mine[id + f]; }
        for (const [x, k] of rowTexts) if (k === id) { if (!seenRows.has(x)) error('text in a row field written while the card was closing disappeared with it'); rowTexts.delete(x); }
      }, () => {});
      return v.settleDown();
    };
    const ops: Record<string, () => Promise<void> | void> = {
      openCard: () => {
        const id = pick(IDS);
        if (v.panel || !v.card(id)) return;
        v.openCard(id);
      },
      // The row fields (lib/rowEdits.ts): the field for a new row, the field of a row, or a
      // text in the box. The field can be written in while the previous text is on its way.
      writeRow: () => {
        if (!v.panel) return;
        const id = v.panel.id, sort = pick(kinds(id));
        const row = pick((((sort === 'comment' ? v.card(id)?.comments : v.card(id)?.checklist) || []) as any[]).filter(x => !x.pending));
        const place = pick([`${sort}:new`, ...(row ? [`${sort}:${row.key}`] : []), ...unsaved(id).filter(([i, e]) => i !== e.slot).map(([i]) => i)]);
        if (row && place === `${sort}:${row.key}`) updateRows(at(id), r => open(r, place, row.text));
        rowTexts.delete(getRows(at(id))[place]?.text);
        const text = `r${++n}`;
        updateRows(at(id), r => write(r, place, text));
        rowTexts.set(text, id);
      },
      // Send from the field, or Try again and Save as new in the box.
      sendRow: async () => {
        if (!v.panel) return;
        const id = v.panel.id, r = rowFields(v, id), loose = r.loose(kinds(id));
        const choice = pick(unsaved(id).filter(([, e]) => e.text !== e.from));
        if (!choice) return;
        const match = loose.find(e => e.id === choice[0]);
        r.send(choice[0], match ? match.to! : choice[1].slot);
        await v.settleDown();
      },
      discardRow: () => {
        if (!v.panel) return;
        const id = v.panel.id, choice = pick(unsaved(id));
        if (!choice) return;
        updateRows(at(id), r => drop(r, choice[0]));
        rowTexts.delete(choice[1].text);
      },
      write: () => { if (!v.panel) return; const f = pick(fields(v.panel.id)), value = text(v.panel.id, f, `u${++n}`); typeIn(f, value); mine[v.panel.id + f] = value; },
      // The value from before a save that is on its way is written back.
      writeBack: () => {
        if (!v.panel) return;
        const id = v.panel.id, waiting = pendingSaves.pendingEdits('P', id), f = pick(Object.keys(waiting));
        if (!f || waiting[f].from === null) return;
        delete mine[id + f];                      // the user has replaced their own text in the field
        writtenBack.add(id + f + waiting[f].from);
        typeIn(f, waiting[f].from!);
      },
      archive: () => remove(id => v.archive(id)),
      remove: () => remove(id => v.remove(id)),
      drag: () => { void v.drag(); return v.settleDown(); },
      vanish: () => { const id = pick(IDS); if (v.file.cards[id]) v.vanish(id); },
      fails: () => v.failNext(),
      undo: () => {
        if (!v.panel) return;
        const f = pick(Object.keys(v.panel.edits));
        if (!f || v.panel.edits[f].from === null) return;
        v.write(f, v.panel.edits[f].from!); delete mine[v.panel.id + f];
      },
      save: async () => {
        if (!v.panel) return;
        const id = v.panel.id, before = v.log.filter(r => r.startsWith('409')).length;
        if (v.save() !== 'sent' || !v.panel) { await v.settleDown(); return; }
        const under = random();
        if (under < 0.3) { await ops.write(); sequence.push('(writes more during the save)'); }
        else if (under < 0.5) { await ops.writeBack(); sequence.push('(writes the old value back during the save)'); }
        await v.settleDown();
        // No 409: nobody else has written, so a clash now would be with the user's own
        // save.
        v.draw(); lookNow();
        if (v.panel && v.log.filter(r => r.startsWith('409')).length === before) {
          for (const f of v.clash()) if (!byAgent.has(v.card(id)![f])) error('the user\'s own save gave a clash');
        }
        if (v.panel && !Object.keys(v.panel.edits).length) v.close();
      },
      close: () => {
        if (!v.panel) return;
        const id = v.panel.id;
        // A closed card asks nothing and throws nothing away: if the operation fails the
        // text is still there.
        if (closed()) { v.writeDraft(); v.leave(); return; }
        // Closing asks about the unsent text in the row fields too, and yes throws it away.
        for (const [, e] of unsaved(id)) rowTexts.delete(e.text);
        updateRows(at(id), r => onlyOnWay(r, pendingSaves.pendingTexts('P', id)));
        if (v.unsaved().length) {
          for (const f of Object.keys(v.panel.edits)) if (mine[id + f] === v.panel.edits[f].value) delete mine[id + f];
          for (const f of Object.keys(v.panel.offer || {})) if (mine[id + f] === v.panel.offer![f].value) delete mine[id + f];
        }
        v.close();
      },
      restore: () => { if (!v.panel?.offer) return; for (const f of Object.keys(v.panel.offer)) mine[v.panel.id + f] = v.panel.offer[f].value; v.restore(); },
      keepMine: () => { if (!v.panel) return; const k = v.clash(); if (!k.length) return; for (const f of k) seen[v.panel.id + f].add(v.card(v.panel.id)![f]); v.keepMine(); },
      takeTheirs: () => { if (!v.panel) return; for (const f of v.clash()) if (mine[v.panel.id + f] === v.panel.edits[f].value) delete mine[v.panel.id + f]; v.takeTheirs(); },
      agent: () => { const id = pick(IDS); if (!v.file.cards[id]) return; const f = pick(fields(id)), value = text(id, f, `g${++n}`); byAgent.add(value); v.agent(id, f, value); },
      // The user ticks an item on the open card. While they change the Markdown text there
      // are no boxes to click.
      tick: async () => {
        if (!v.panel || 'markdown' in v.panel.edits) return;
        const p = pick((v.card(v.panel.id)?.checklist || []).filter((x: any) => !x.pending) as any[]);
        if (!p) return;
        const id = v.panel.id;
        v.item(id, { itemKey: p.key, itemDone: !p.done });
        // The text with their own click in it is made by the user, also when it happens to
        // equal a text that the agent wrote before.
        const own = v.card(id)?.markdown;
        if (typeof own === 'string') seen[`${id}markdown`].add(own);
        await v.settleDown();
      },
      // An agent does the same. On the Markdown card that changes the text, and the user
      // has not seen the new one.
      agentTicks: () => {
        const id = pick(['a', 'm']), p = pick((v.file.cards[id]?.checklist || []) as any[]);
        if (!p) return;
        v.agentTicks(id, p.key, !p.done);
        // … unless it happens to be a text already seen: the box ticked and cleared again.
        const text = v.file.cards[id].markdown;
        if (typeof text === 'string' && !seen[`${id}markdown`].has(text)) byAgent.add(text);
      },
      // An open card takes the file at once.
      poll: () => v.poll(),
      pause: () => v.pause(),
      release: () => v.release(),
      reload: () => v.reload(),
    };
    const outside = ['openCard', 'openCard', 'openCard', 'openCard', 'archive', 'remove', 'drag', 'drag', 'agent', 'agentTicks', 'poll', 'pause', 'release', 'reload'];
    const inside = ['write', 'write', 'write', 'write', 'save', 'save', 'save', 'save', 'undo', 'close', 'restore', 'keepMine', 'keepMine', 'takeTheirs', 'writeBack', 'archive', 'fails', 'agent', 'agent', 'tick', 'tick', 'writeRow', 'writeRow', 'writeRow', 'sendRow', 'sendRow', 'discardRow', 'agentTicks', 'poll', 'poll', 'pause', 'release', 'reload'];
    for (let k = 0; k < 30; k++) {
      if (random() < 0.6) { v.draw(); lookNow(); sequence.push('(drawn)'); }
      const op = random() < 0.01 ? 'vanish' : pick(v.panel ? inside : outside);
      sequence.push(op);
      // A closed card: every field and button is off, only what is outside happens.
      if (closed() && !['close', 'agent', 'agentTicks', 'poll', 'pause', 'release', 'reload', 'fails', 'vanish'].includes(op)) { closedCount++; continue; }
      await ops[op]();
      steps++;
      lookNow();
      if (v.running === 0 && v.saving) error('"saving" got stuck');
      // The row fields: text written and not thrown away stays as an entry until it is in
      // the file, and is never there twice. If it is not on its way it is seen, in its
      // field or in the box.
      for (const [text, id] of rowTexts) {
        const k = v.file.cards[id];
        const inFile = k ? [...(k.comments || []), ...(k.checklist || [])].filter((r: any) => r.text === text).length : 0;
        if (inFile > 1) error('a row from a row field was written twice');
        if (inFile === 1) { rowTexts.delete(text); continue; }
        const post = Object.entries(getRows(at(id))).find(([, e]) => e.text === text);
        if (!post) { error('text in a row field disappeared without being in the file'); rowTexts.delete(text); continue; }
        const [i, e] = post, card = v.card(id);
        if (!card || pendingSaves.pendingTexts('P', id).has(i)) continue;
        const hasField = i === e.slot && (slotKey(i) === null || !!rowOf(i, card));
        if (!hasField && !rowFields(v, id).loose(kinds(id)).some(x => x.id === i)) error('text in a row field is not shown anywhere');
      }
      v.writeDraft();
      for (const key of Object.keys(mine)) {
        const id = key[0], f = key.slice(1), value = mine[key];
        const inDraft = draftEdits(v.draft(id), v.card(id))[f]?.value;
        const inPanel = v.panel?.id === id ? v.panel.edits[f]?.value : null;
        const offered = v.panel?.id === id ? v.panel.offer?.[f]?.value : null;
        const waiting = pendingSaves.pendingEdits('P', id)[f]?.value;
        if (![inDraft, inPanel, offered, waiting].includes(value)) { error('the user\'s unsaved text is nowhere'); delete mine[key]; }
      }
    }
    clashCount += v.log.filter(r => r.startsWith('409')).length;
    v.stop();
  }
  eq([...violations], [], `random test: no violations in ${SEQUENCES} sequences (${steps} steps, ${writes} written fields, ${clashCount} 409)`);
  truthy(archivedCount > SEQUENCES / 5 && closedCount > SEQUENCES / 50, `random test: cards are archived and deleted, and input is tried while they wait (${archivedCount}, ${closedCount})`);
  truthy(writes > SEQUENCES / 2 && clashCount > SEQUENCES / 5, `random test: the sequences do write and clash (${writes} written fields, ${clashCount} 409)`);
}

// ── Text that becomes HTML (safeHtml.ts) ── Every place in src/ that makes HTML of a
// string uses safeHtml. What that lets through needs a browser:
// tools/browser-e2e/foreign-file.ts.
{
  const SINK = /\.(inner|outer)HTML\s*=[^=]|__html:|insertAdjacentHTML|'insertHTML'|document\.write|createContextualFragment|DOMParser|HTMLUnsafe|srcdoc/i;
  const src = resolve(import.meta.dirname, '../src');
  const places = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter(f => /\.tsx?$/.test(f) && f !== join('lib', 'safeHtml.ts'))
    .flatMap(f => readFileSync(join(src, f), 'utf8').split('\n')
      .map((line, i) => ({ where: `${f}:${i + 1}`, line: line.trim() })))
    .filter(r => SINK.test(r.line) && !r.line.startsWith('//'));
  truthy(places.length > 0, 'text that becomes HTML: the test finds the places');
  eq(places.filter(r => !r.line.includes('safeHtml(')).map(r => `${r.where} ${r.line}`), [], 'text that becomes HTML goes through safeHtml');
}

{
  // The grey columns: a quick board never waits for them, and once shown they stay a moment.
  const shown = 1000 + SHOW_AFTER_MS;
  eq(stayFor(1000, shown - 1), 0, 'loading: a board that comes before the grey columns is shown at once');
  eq(stayFor(1000, shown), STAY_MS, 'loading: right after them it waits');
  eq(stayFor(1000, shown + STAY_MS - 10), 10, 'loading: … only for the rest of the moment');
  eq(stayFor(1000, shown + STAY_MS + 5000), 0, 'loading: a slow board is shown at once');
}

console.log(`\nclient-state-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
