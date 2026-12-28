// The texts in the panel's row fields (rowEdits.ts), per card, in localStorage
// (`wahss-rows:<project>:<cardId>`) and read with useSyncExternalStore.
//
// The panel does not own them: an answer that comes after it was closed changes the same
// place that a newly opened panel reads.
//
// If the storage refuses (private mode, full), memory is used until it accepts: the text
// stays as long as the tab lives.
import { readStored } from './cardKey.ts';
import type { Rows } from './rowEdits.ts';

const PREFIX = 'wahss-rows:';
const EMPTY: Rows = {};
const memory = new Map<string, Rows>();
// The last form read of each card, so that unchanged storage gives the same object.
const parsed = new Map<string, { raw: string; rows: Rows }>();
const listeners = new Set<() => void>();

export function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

// Entries of an unknown form are left out: older versions stored something else here.
function parse(raw: string): Rows {
  try {
    const rows = JSON.parse(raw);
    if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return EMPTY;
    return Object.fromEntries(Object.entries(rows as Record<string, any>).filter(([, e]) => typeof e?.slot === 'string' && typeof e.text === 'string'));
  } catch { return EMPTY; }
}

export function getRows(cardId: string | null | undefined): Rows {
  if (!cardId) return EMPTY;
  const held = memory.get(cardId);
  if (held) return held;
  let raw: string | null = null;
  try { raw = readStored(PREFIX, cardId); } catch { /* no storage */ }
  if (!raw) return EMPTY;
  const last = parsed.get(cardId);
  if (last?.raw === raw) return last.rows;
  const rows = parse(raw);
  parsed.set(cardId, { raw, rows });
  return rows;
}

/** The card has a new id, from a repair. */
export function moveRows(from: string, to: string) {
  const rows = getRows(from);
  if (Object.keys(rows).length === 0) return;
  updateRows(to, () => rows);
  updateRows(from, () => EMPTY);
}

export function updateRows(cardId: string | null | undefined, fn: (rows: Rows) => Rows) {
  if (!cardId) return;
  const before = getRows(cardId), next = fn(before);
  if (next === before) return;
  try {
    if (Object.keys(next).length > 0) localStorage.setItem(`${PREFIX}${cardId}`, JSON.stringify(next));
    else localStorage.removeItem(`${PREFIX}${cardId}`);
    memory.delete(cardId);
  } catch { memory.set(cardId, next); }
  for (const cb of listeners) cb();
}
