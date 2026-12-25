// The settings of the board that follow the user between devices: hidden and ordered
// project tabs, hidden and collapsed columns per project, and `doneKeep`, how many
// cards Done keeps. The write path reads doneKeep when it archives (doneKeep() in
// index.ts), so the PUT route validates it. What you are looking at right now (the
// active project, the filter) is kept in the browser of each device instead.
//
// A change is sent to all open boards over SSE. The last write wins. That requires
// ONE server per state folder: persist() writes everything this server has in
// memory, so a second one on the same folder, which loaded the file earlier, would
// silently write back old values.

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { LEGACY_COLUMN_IDS } from './columns.ts';
import { UI_STATE_PATH as DEFAULT_PATH } from './paths.ts';

// Merged per project: a PUT from the board has only ONE project's part and must not
// delete the columns of the others. Every other key is replaced.
const PER_PROJECT_KEYS = new Set(['hiddenCols', 'collapsedCols']);

/** The client may add keys. They are saved as they are. */
export type UiState = { hiddenProjects: string[]; projectOrder: string[]; hiddenCols: Record<string, string[]>; collapsedCols: Record<string, string[]>;[key: string]: any; };
function emptyState(): UiState {
  return { hiddenProjects: [], projectOrder: [], hiddenCols: {}, collapsedCols: {} };
}

let state: UiState | null = null;              // loaded at first use
const sseClients: Set<{ write: (chunk: string) => unknown; }> = new Set();  // responses with an open SSE stream

function ensureDir(p: string) {
  const dir = dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

// Column ids from earlier versions, in a saved file.
function migrateColumnIds(s: UiState): UiState {
  for (const key of PER_PROJECT_KEYS) {
    const perProject = s[key];
    if (!perProject) continue;
    for (const proj of Object.keys(perProject)) {
      if (Array.isArray(perProject[proj])) {
        perProject[proj] = perProject[proj].map(id => LEGACY_COLUMN_IDS.get(id) ?? id);
      }
    }
  }
  return s;
}

export function loadUiState(path = DEFAULT_PATH): UiState {
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      state = migrateColumnIds({ ...emptyState(), ...parsed });
    } else {
      state = emptyState();
    }
  } catch (e) {
    console.warn('[ui-state] could not read the state:', e.message);
    state = emptyState();
  }
  return state;
}

export function getUiState(): UiState {
  if (!state) return loadUiState();
  return state;
}

function persist(path: string) {
  try {
    ensureDir(path);
    const tmp = path + '.tmp';
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmp, path);
  } catch (e) {
    console.warn('[ui-state] could not save the state:', e.message);
  }
}

// Merges a patch into the state, without changing `base`.
export function mergeUiState(base: Partial<UiState> | null | undefined, patch: any): UiState {
  const out = { ...emptyState(), ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (PER_PROJECT_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = { ...(base?.[k] || {}), ...v };
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Merges, saves and broadcasts. `cid` is the client that made the change. It is sent
// along so that the sender can ignore its own echo.
export function applyUiPatch(patch: any, cid: unknown, path = DEFAULT_PATH) {
  state = mergeUiState(getUiState(), patch);
  persist(path);
  broadcast(cid);
  return state;
}

// A column has a new id (it was renamed, column-ops.ts): move the project's keys, so
// that a hidden or collapsed column stays so under its new name. Returns the SAME
// object when nothing changed.
//
// The new id can already be in the list, left from an earlier column with that name.
// Then it becomes one entry, not two.
export function renameColumnInState(base: UiState, project: string, from: string, to: string): UiState {
  if (from === to) return base;
  let out = base;
  for (const key of PER_PROJECT_KEYS) {
    const list = base[key]?.[project];
    if (!Array.isArray(list) || !list.includes(from)) continue;
    const next = [...new Set(list.map((id: string) => (id === from ? to : id)))];
    if (out === base) out = { ...base };
    out[key] = { ...base[key], [project]: next };
  }
  return out;
}

export function renameColumnInUiState(project: string, from: string, to: string, path = DEFAULT_PATH) {
  return saveColumnChange(renameColumnInState(getUiState(), project, from, to), path);
}

function saveColumnChange(next: UiState, path: string) {
  if (next === state) return state;
  state = next;
  persist(path);
  broadcast(null);
  return state;
}

// The column is gone from the file: remove its id too. A new column with the same
// name must not start out hidden or collapsed.
export function removeColumnFromState(base: UiState, project: string, id: string): UiState {
  let out = base;
  for (const key of PER_PROJECT_KEYS) {
    const list = base[key]?.[project];
    if (!Array.isArray(list) || !list.includes(id)) continue;
    if (out === base) out = { ...base };
    out[key] = { ...base[key], [project]: list.filter((x: string) => x !== id) };
  }
  return out;
}

export function removeColumnFromUiState(project: string, id: string, path = DEFAULT_PATH) {
  return saveColumnChange(removeColumnFromState(getUiState(), project, id), path);
}

function broadcast(cid: unknown) {
  const payload = `data: ${JSON.stringify({ cid: cid || null, state })}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { /* a dead client is removed when it closes */ }
  }
}

// Sends the current state at once and then every change. Returns the function that
// removes the client.
export function addSseClient(res: { write: (chunk: string) => unknown; }, _cid?: unknown) {
  res.write(`data: ${JSON.stringify({ cid: null, state: getUiState() })}\n\n`);
  sseClients.add(res);
  return () => sseClients.delete(res);
}

export function _sseClientCount() { return sseClients.size; }
export { DEFAULT_PATH, emptyState };
