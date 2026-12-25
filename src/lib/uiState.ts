// The board settings that follow the user between devices: tabs, hidden and collapsed
// columns per project, the settings menu and the Done limit. The server has the truth.
// localStorage is a cache for the first render and for when the server cannot be reached,
// and changes from other tabs and devices are read at intervals.
//
// The open project and the filters are NOT here: where the user is looking belongs to the
// device.

import { t } from './i18n.ts';
import { serverError } from './serverText.ts';
import { oneAtATime } from './boardRead.ts';
import { onShown } from './onShown.ts';

const BASE = 'api/ui-state';

// null on error: the caller uses its cache.
export async function fetchUiState() {
  try {
    const r = await fetch(BASE);
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// This tab's own changes: `writes` is how many there have been, `writing` how many wait or
// are on their way. A read that overlaps one is not used.
let writing = 0, writes = 0;
// What a listener was told last says nothing after a change of our own: the page shows
// something else. The next read is told, also when it is the same as before, so that a tab
// always comes back to what the server has, also when the write failed.
function changed() {
  writes++;
  for (const tell of listeners.keys()) listeners.set(tell, null);
}

// One write at a time. Two at once can land in the other order, and the older value win.
let tail: Promise<unknown> = Promise.resolve();
function put(body: () => unknown): Promise<Response> {
  writing++;
  const mine = tail.then(() => fetch(BASE, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body()),
    signal: AbortSignal.timeout(30_000),
  }));
  tail = mine.catch(() => {}).then(() => { writing--; });
  return mine;
}

// Patches are collected for a moment, and while an earlier write is out, and sent together.
// The server merges the per-project maps, so sending { hiddenCols: { [project]: [...] } }
// does not touch other projects.
//
// The moment is short: a change from another tab during it would be overwritten by ours.
const COLLECT_MS = 100;
let pending: Record<string, any> | null = null;
export function pushUiPatch(patch: Record<string, any>) {
  changed();
  const waits = pending !== null;
  pending = mergePending(pending || {}, patch);
  if (waits) return;
  setTimeout(() => {
    // The next read shows what the server has, also when this fails.
    put(() => { const body = { patch: pending }; pending = null; return body; }).catch(() => {});
  }, COLLECT_MS);
}

// Sent on its own and awaited, not through pushUiPatch, which never reads the answer. The
// server refuses an invalid value, and the menu can then show the error.
export async function saveDoneKeep(value: number) {
  changed();
  const r = await put(() => ({ patch: { doneKeep: value } }));
  if (!r.ok) {
    let msg = '';
    try { msg = serverError(await r.json()); } catch { /* no JSON body */ }
    throw new Error(msg || t('error.serverStatus', { status: String(r.status) }));
  }
}

// The same rule as when the server merges, so that collected patches have the same effect
// as patches sent one by one.
function mergePending(base: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if ((k === 'hiddenCols' || k === 'collapsedCols') && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = { ...(base[k] || {}), ...v };
    } else {
      out[k] = v;
    }
  }
  return out;
}

// `onRemote` is called with the server's state, at first and then when it has changed.
// Returns a cleanup.
//
// The state is read at intervals. It is not a stream, because a browser keeps at most six
// connections to an address over HTTP/1.1, for all its tabs together, and a stream holds one
// for as long as the tab is open: a few tabs would leave none for loading and saving.
//
// A hidden page does not read. It reads at once when it is shown again.
const READ_MS = 2000;
// One reader for the whole tab, however many listen. Each listener has the state it was
// told last, or null.
const listeners = new Map<(state: any) => void, string | null>();
const readings = oneAtATime();
let stopReading: (() => void) | null = null;

async function read(again = false) {
  if (document.visibilityState === 'hidden' || writing > 0 || pending) return;
  const reading = readings.begin(again);
  if (!reading) return;
  const before = writes;
  const state = await fetchUiState();
  const newest = reading.isNewest();
  reading.end();
  // Not an answer from before this tab's own change, which would undo it on the page.
  if (!newest || !state || writes !== before) return;
  const text = JSON.stringify(state);
  for (const [tell, last] of [...listeners]) {
    if (last === text) continue;
    listeners.set(tell, text);
    tell(state);
  }
}

export function subscribeUiState(onRemote: (state: any) => void) {
  listeners.set(onRemote, null);
  if (!stopReading) {
    const timer = setInterval(() => { void read(); }, READ_MS), off = onShown(() => { void read(true); });
    stopReading = () => { clearInterval(timer); off(); };
  }
  return () => {
    listeners.delete(onRemote);
    if (listeners.size === 0) { stopReading?.(); stopReading = null; }
  };
}
