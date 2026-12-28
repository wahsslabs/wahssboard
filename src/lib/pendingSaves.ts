// Saves that have been sent but have not landed, usually because a commit hook has paused
// the writes (api.ts). A save outlives the panel: the user can close it, open something
// else and come back. This module owns what must survive with it:
//
// - the waiting and failed saves of each card, which the board applies on top of the
//   columns (`overlay`) so that the card shows the new values;
// - who holds the card locks. A panel and one or more saves can hold the SAME lock (the
//   same tab gets the same lockId), and it is released only when the last holder lets go.
//   Otherwise closing a reopened panel would release the lock under a save that still
//   waits;
// - the heartbeat of a lock while a save holds it. The panel's own stops with the panel,
//   and a pause can last longer than the lock lives.
//
// No React and no DOM at import. The network goes through `io`, which the tests replace.

// The overlay uses the same list of fields as the draft, so that a save cannot change
// something the overlay does not show.
import { DRAFT_FIELDS } from './drafts.ts';
import type { Edits } from './cardEdits.ts';
import { setItemDone } from '../../server/checklist-line.ts';

// A change of a checklist item, as in the PATCH body (docs/api.md): tick, add, change or
// remove. Or of a comment: new (`comment`), changed (`comment` and `commentKey`) or removed
// (`deleteComment`).
export type ItemChange = { itemKey?: string; itemDone?: boolean; item?: string; deleteItem?: string; comment?: string; commentKey?: string; deleteComment?: string };

const HEARTBEAT_MS = 30 * 1000;
const LOCK_TTL_S = 90;
type Io = {
  heartbeatMs: number;
  release: (lockId: string, opts?: { keepalive?: boolean }) => any;
  refresh: (lockId: string) => any;
};
const io: Io = {
  heartbeatMs: HEARTBEAT_MS,
  release: (lockId, { keepalive = false } = {}) =>
    fetch(`api/lock/${encodeURIComponent(lockId)}`, { method: 'DELETE', ...(keepalive ? { keepalive: true } : {}) }),
  refresh: (lockId) => fetch(`api/lock/${encodeURIComponent(lockId)}/refresh`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: LOCK_TTL_S }),
  }),
};

let version = 0;
const listeners = new Set<() => void>();
const settledListeners = new Set<(e: any) => void>();
const failedListeners = new Set<(e: any) => void>();
// `sent` is the changes of the save with their starting values (cardEdits.ts), `updates`
// the same fields as in the PATCH body. `item` is a change of a checklist item or comment;
// such a save has no fields. `textId` is the text it carries from a row field
// (rowEdits.ts).
//
// `closing` is an archiving or a deletion, from the user's yes until it is settled. The
// card is closed for input in the meantime. `fell` tells which kind of write of the card
// failed while it waited.
export type Closing = 'archive' | 'delete';
type Entry = { token: number; project: string; cardId: string; updates: Record<string, any>; sent: Edits | null; item: ItemChange | null; textId: string | null; closing: { kind: Closing; fell: 'text' | 'other' | null } | null; lockId: string | null; state: 'pending' | 'failed' };
let entries: Entry[] = [];
let nextToken = 1;
const holds = new Map<string, Map<unknown, { beat: boolean }>>();       // lockId → owner → { beat }
const beats = new Map<string, ReturnType<typeof setInterval>>();       // lockId → interval id
let pagehideBound = false;

function bump() {
  version++;
  for (const cb of listeners) { try { cb(); } catch { /* one listener's error does not stop the others */ } }
}

// The contract of useSyncExternalStore.
export function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
export function getVersion() { return version; }

// Called with { project, cardId, updates, card } and, when the save had them, `sent`. An
// open form uses it to show what the server really wrote, since it cleans the HTML (<b> →
// <strong>).
/** @returns removes the listener */
export function onSettled(cb: (e: any) => void): () => void {
  settledListeners.add(cb);
  return () => settledListeners.delete(cb);
}

// Called with { project, cardId, updates, status, message } and, when they exist, `sent`
// (see settle) and `clash`. A panel that was reopened while the save waited has no other
// way to know: its form still shows the new text, and closing it would ask about throwing
// away the only copy without a reason.
/** @returns removes the listener */
export function onFailed(cb: (e: any) => void): () => void {
  failedListeners.add(cb);
  return () => failedListeners.delete(cb);
}

// ── Locks: holders and heartbeat ──

function startBeat(lockId: string) {
  if (beats.has(lockId)) return;
  const id = setInterval(async () => {
    try {
      const r = await io.refresh(lockId);
      // 404: the lock has run out. It is not taken again, because a new lockId would stop
      // the queued PATCH, which carries the old one in its header.
      if (r && r.status === 404) stopBeat(lockId);
    } catch { /* network error: the next tick tries again */ }
  }, io.heartbeatMs);
  if (typeof id === 'object' && id && typeof id.unref === 'function') id.unref();
  beats.set(lockId, id);
}
function stopBeat(lockId: string) {
  const id = beats.get(lockId);
  if (id === undefined) return;
  clearInterval(id);
  beats.delete(lockId);
}
function needsBeat(lockId: string): boolean {
  const m = holds.get(lockId);
  if (!m) return false;
  for (const v of m.values()) if (v.beat) return true;
  return false;
}

function bindPagehide() {
  if (pagehideBound || typeof window === 'undefined' || !window.addEventListener) return;
  pagehideBound = true;
  // A tab that closes releases all its locks. Fetch with keepalive survives the unloading
  // of the page.
  window.addEventListener('pagehide', () => {
    for (const lockId of holds.keys()) {
      try { io.release(lockId, { keepalive: true }); } catch { /* last chance */ }
    }
  });
}

// An owner (a panel, a save) takes hold of a lock. `beat: true`: the owner needs the lock
// kept alive. Saves do, the panel has its own heartbeat.
export function hold(lockId: string | null | undefined, owner: unknown, { beat = false } = {}) {
  if (!lockId) return;
  bindPagehide();
  let m = holds.get(lockId);
  if (!m) { m = new Map(); holds.set(lockId, m); }
  m.set(owner, { beat });
  if (beat) startBeat(lockId);
}

// Requests for a lock that wait for an answer (cardLock.ts). A tab gets the SAME lock each
// time it asks, so an answer on its way can carry the very lock that is being released: a
// panel is closed and the card opened again. The new panel would then be without the lock
// and believe that it had it.
const asked = new Set<Promise<unknown>>();
export function lockAsked(answer: Promise<unknown>) {
  asked.add(answer);
  const finish = () => { asked.delete(answer); };
  answer.then(finish, finish);
}

// Released only when no answer about a lock is on its way, and if nobody has taken it in
// the meantime.
function release(lockId: string) {
  if (asked.size > 0) {
    void Promise.allSettled([...asked]).then(() => { if (!holds.has(lockId)) release(lockId); });
    return;
  }
  try { Promise.resolve(io.release(lockId)).catch(() => {}); } catch { /* ignored */ }
}

// The lock is released only when no holder is left.
export function drop(lockId: string | null | undefined, owner: unknown) {
  if (!lockId) return;
  const m = holds.get(lockId);
  if (!m || !m.delete(owner)) return;
  if (!needsBeat(lockId)) stopBeat(lockId);
  if (m.size === 0) {
    holds.delete(lockId);
    release(lockId);
  }
}

// ── Waiting saves ──

// `updates` is the fields the save sends, as in the PATCH body (null clears one). Returns a
// token for settle(). The save holds the card's lock until it is settled.
export function begin(project: string, cardId: string, { updates = {}, sent = null, item = null, textId = null, closing = null, lockId = null }: { updates?: Record<string, any>; sent?: Edits | null; item?: ItemChange | null; textId?: string | null; closing?: Closing | null; lockId?: string | null }): number {
  const token = nextToken++;
  entries.push({ token, project, cardId, updates: { ...updates }, sent: sent ? { ...sent } : null, item, textId, closing: closing && { kind: closing, fell: null }, lockId, state: 'pending' });
  if (lockId) hold(lockId, token, { beat: true });
  bump();
  return token;
}

// The lock arrived after `begin`. From now on the save holds it.
export function giveLock(token: number, lockId: string | null) {
  const e = entries.find(x => x.token === token);
  if (!e || !lockId) return;
  e.lockId = lockId;
  hold(lockId, token, { beat: true });
}

// ok=true: the save landed, and `card` is what the server wrote. ok=false: it failed with
// `error`. The card keeps a "not saved" mark until it is opened (`clearFailed`), and the
// overlay lets go of the new values.
//
// Later saves waiting for the SAME card started from the values of this one, because the
// card showed them. When this one is settled their starting values move: to what landed, or
// back to where this save started when it failed. Otherwise the later save is compared with
// a value the file never got. When this one failed, a field that a later save carries is
// not given to the listeners: the later save owns it now.
export function settle(token: number, ok: boolean, card: any = null, error: { status?: number; message?: string; clash?: boolean; body?: any } | null = null) {
  const e = entries.find(x => x.token === token);
  if (!e) return;
  if (ok) entries = entries.filter(x => x !== e);
  else {
    e.state = 'failed';
    for (const c of entries) if (c.closing && c.state === 'pending' && c.project === e.project && c.cardId === e.cardId) c.closing.fell ??= e.textId ? 'text' : 'other';
  }
  const later = entries.filter(r => r !== e && r.state === 'pending' && r.project === e.project && r.cardId === e.cardId && r.sent);
  let sent = e.sent;
  if (sent) {
    for (const r of later) {
      for (const f of Object.keys(r.sent!)) {
        if (sent[f] && r.sent![f].from === sent[f].value) {
          r.sent![f] = { ...r.sent![f], from: ok ? (card?.[f] || '') : sent[f].from };
        }
      }
    }
    if (!ok) {
      const carried = new Set(later.flatMap(r => Object.keys(r.sent!)));
      sent = Object.fromEntries(Object.entries(sent).filter(([f]) => !carried.has(f)));
    }
  }
  drop(e.lockId, token);
  bump();
  if (ok) {
    for (const cb of settledListeners) {
      try { cb({ project: e.project, cardId: e.cardId, updates: e.updates, card, ...(sent && { sent }) }); } catch { /* ignored */ }
    }
  } else {
    for (const cb of failedListeners) {
      try {
        cb({ project: e.project, cardId: e.cardId, updates: e.updates, status: error?.status ?? null, message: error?.message || '', code: error?.body?.code, ...(sent && { sent }), ...(error?.clash && { clash: true }) });
      } catch { /* ignored */ }
    }
  }
}

// The changes of the save as they are NOW: an earlier save may have moved the starting
// values (see settle). The retry after a 409 compares with these.
export function sentOf(token: number): Edits | null {
  return entries.find(x => x.token === token)?.sent ?? null;
}

// The changes in the card's waiting saves, in the order they began.
export function pendingEdits(project: string, cardId: string): Edits {
  const out: Edits = {};
  for (const e of entries) {
    if (e.state === 'pending' && e.project === project && e.cardId === cardId && e.sent) Object.assign(out, e.sent);
  }
  return out;
}

// The texts from the card's row fields that are on their way: their ids in rowStore.ts.
export function pendingTexts(project: string, cardId: string | null | undefined): Set<string> {
  return new Set(entries.flatMap(e => (e.state === 'pending' && e.project === project && e.cardId === cardId && e.textId ? [e.textId] : [])));
}

// Whether the card waits to be archived or deleted. It is then closed for input.
export function closingOf(project: string, cardId: string | null | undefined): Closing | null {
  return entries.find(e => e.closing && e.state === 'pending' && e.project === project && e.cardId === cardId)?.closing?.kind ?? null;
}
export const isClosing = (project: string, cardId: string | null | undefined): boolean => closingOf(project, cardId) !== null;

// Waits for the other writes of the card. Tells what has failed since the closing `token`
// began: a text from a row field, something else, or null.
export function whenSettled(token: number): Promise<'text' | 'other' | null> {
  const c = entries.find(e => e.token === token);
  return new Promise(resolve => {
    const check = () => {
      if (entries.some(e => !e.closing && e.state === 'pending' && e.project === c?.project && e.cardId === c.cardId)) return;
      listeners.delete(check);
      resolve(c?.closing?.fell ?? null);
    };
    listeners.add(check);
    check();
  });
}

export function hasPending(project: string, cardId: string): boolean {
  return entries.some(e => e.state === 'pending' && e.project === project && e.cardId === cardId);
}

export function pendingIds(project: string): Set<string> {
  return new Set(entries.filter(e => e.state === 'pending' && e.project === project).map(e => e.cardId));
}
export function failedIds(project: string): Set<string> {
  return new Set(entries.filter(e => e.state === 'failed' && e.project === project).map(e => e.cardId));
}

// The "not saved" mark goes away when the card is opened, or when the panel itself shows
// the error.
export function clearFailed(project: string, cardId: string) {
  const before = entries.length;
  entries = entries.filter(e => !(e.state === 'failed' && e.project === project && e.cardId === cardId));
  if (entries.length !== before) bump();
}

// Applies waiting saves on top of the columns, in the order they began. Only cards that
// EXIST are changed: one that has been archived or deleted never comes back. Returns the
// same array when nothing waits, so that nothing is redrawn.
export function overlay(columns: any[], project: string): any[] {
  const pending = entries.filter(e => e.state === 'pending' && e.project === project);
  if (pending.length === 0) return columns;
  const byCard = new Map<string, Entry[]>();
  for (const e of pending) byCard.set(e.cardId, [...(byCard.get(e.cardId) || []), e]);
  let changed = false;
  const out = columns.map(col => {
    let colChanged = false;
    const cards = col.cards.map((c: any) => {
      const mine = byCard.get(c.id);
      if (!mine) return c;
      let next: Record<string, any> = { ...c };
      for (const e of mine) {
        for (const f of DRAFT_FIELDS) {
          if (!(f in e.updates)) continue;
          // `markdown` is null on a card without a text on several lines, also when the
          // text was just cleared.
          next[f] = f === 'markdown' ? (e.updates[f] || null) : (e.updates[f] ?? '');
        }
        if (e.item) next = withItemChange(next, e.item, e.token);
      }
      if (mine.some(changesText)) next = lockTwins(c, next);
      colChanged = true;
      return next;
    });
    if (!colChanged) return col;
    changed = true;
    return { ...col, cards };
  });
  return changed ? out : columns;
}

// ── Locked rows ──
//
// A row is found by a key made from its text (server/card-checklist.ts). While a new text
// is on its way the key is about to change, so the row is locked (`pending`) until the
// answer has come. Every click then carries the key the row really has, and no key needs to
// be followed. A tick locks nothing, since it does not change the key.
//
// Twins, items with the same text, get their keys from the WHOLE body, so they change when
// the text of another row does. They are locked while any text on the card waits. Both the
// file's list and the shown one count: a row is a twin in the file until the write lands,
// and can become one when it does.
const changesText = (e: Entry): boolean => (e.item
  ? typeof e.item.item === 'string' || typeof e.item.deleteItem === 'string'
  : 'description' in e.updates || 'markdown' in e.updates);
// The text of an item without its form. The file has the server's HTML and the waiting text
// is encoded by us, so the same text can look different (`>` and `&gt;`, `<b>` and
// `<strong>`). Rather one row locked too many than a twin that is missed. A code above the
// range of Unicode is left as it is, because `String.fromCodePoint` throws on it.
const decoded = (html: string) => html.replace(/&#(\d+);/g, (code, n) => (Number(n) > 0x10FFFF ? code : String.fromCodePoint(Number(n)))).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
// Without a '>' after it no '<' starts a tag, and looking for one from each would take long.
const plain = (html: string) => {
  const text = decoded(html), end = text.lastIndexOf('>') + 1;
  return (text.slice(0, end).replace(/<\/?[a-z][^>]*>/gi, '') + text.slice(end)).replace(/\s+/g, ' ').trim();
};
function lockTwins(file: Record<string, any>, next: Record<string, any>): Record<string, any> {
  if (!Array.isArray(next.checklist)) return next;
  const twins = new Set<string>();
  for (const list of [file.checklist, next.checklist]) {
    const seen = new Set<string>();
    for (const i of Array.isArray(list) ? list : []) {
      const text = plain(i.text);
      if (seen.has(text)) twins.add(text);
      seen.add(text);
    }
  }
  return { ...next, checklist: next.checklist.map((i: any) => (i.pending || !twins.has(plain(i.text)) ? i : { ...i, pending: true })) };
}

// A waiting change of a row, as the card shows it until the server has answered. A tick
// also changes the box in `markdown`: otherwise a change of the text would start from a
// line that the user's own click is about to rewrite, and clash with it.
const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function withItemChange(card: Record<string, any>, change: ItemChange, token: number): Record<string, any> {
  if (typeof change.comment === 'string' || change.deleteComment) {
    // Newest first. The server sets author and time: a waiting new comment is shown as the
    // user's own, without a time.
    const thread: any[] = Array.isArray(card.comments) ? card.comments : [];
    if (change.deleteComment) return { ...card, comments: thread.filter(c => c.key !== change.deleteComment) };
    // The text has not been cleaned by the server yet, so it is shown encoded.
    const text = escapeHtml(change.comment || '').replace(/&lt;br&gt;/g, '<br>');
    if (!change.commentKey) return { ...card, comments: [{ key: `pending-${token}`, at: '', author: 'human', text, pending: true }, ...thread] };
    return { ...card, comments: thread.map(c => (c.key === change.commentKey ? { ...c, text, pending: true } : c)) };
  }
  const list: any[] = Array.isArray(card.checklist) ? card.checklist : [];
  if (change.deleteItem) return { ...card, checklist: list.filter(i => i.key !== change.deleteItem) };
  if (!change.itemKey) {
    if (typeof change.item !== 'string') return card;
    return { ...card, checklist: [...list, { key: `pending-${token}`, text: escapeHtml(change.item), done: change.itemDone === true, depth: 0, row: null, pending: true }] };
  }
  const at = list.find(i => i.key === change.itemKey);
  if (!at) return card;
  const done = typeof change.itemDone === 'boolean' ? change.itemDone : at.done;
  const checklist = list.map(i => (i === at ? { ...i, done, ...(typeof change.item === 'string' && { text: escapeHtml(change.item), pending: true }) } : i));
  let markdown = card.markdown;
  if (typeof markdown === 'string' && typeof at.row === 'number' && done !== at.done) {
    const lines = markdown.split('\n');
    if (at.row < lines.length) lines[at.row] = setItemDone(lines[at.row], done);
    markdown = lines.join('\n');
  }
  return { ...card, checklist, markdown };
}

// One card with its waiting saves applied. The panel uses it to see what waits NOW, also
// when a late answer arrives before the next render.
export function overlayCard<T extends { id?: string } | null | undefined>(card: T, project: string): T {
  return card ? overlay([{ cards: [card] }], project)[0].cards[0] : card;
}

// For tests, which cannot wait for a heartbeat and have no network.
export function __setIoForTest(patch: Partial<Io>) { Object.assign(io, patch); }
export function __resetForTest() {
  for (const id of beats.values()) clearInterval(id);
  beats.clear();
  holds.clear();
  asked.clear();
  entries = [];
  version = 0;
  listeners.clear();
  settledListeners.clear();
  failedListeners.clear();
  io.heartbeatMs = HEARTBEAT_MS;
}
