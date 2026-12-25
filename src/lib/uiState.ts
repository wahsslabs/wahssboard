// The board settings that follow the user between devices: tabs, hidden and collapsed
// columns per project, the settings menu and the Done limit. The server has the truth.
// localStorage is a cache for the first render and for when the server cannot be reached,
// and changes from other devices arrive over SSE.
//
// The open project and the filters are NOT here: where the user is looking belongs to the
// device.

import { t } from './i18n.ts';
import { serverError } from './serverText.ts';

const BASE = 'api/ui-state';

// Lets us ignore our OWN echo in the stream, which would overwrite what was just set.
const CID = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

export function getClientId() { return CID; }

// null on error: the caller uses its cache.
export async function fetchUiState() {
  try {
    const r = await fetch(BASE);
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// Patches are collected for a moment and sent together. The server merges the per-project
// maps, so sending { hiddenCols: { [project]: [...] } } does not touch other projects.
let timer: ReturnType<typeof setTimeout> | null = null;
let pending: Record<string, any> | null = null;
export function pushUiPatch(patch: Record<string, any>) {
  pending = mergePending(pending || {}, patch);
  if (timer) return;
  timer = setTimeout(() => {
    const body = { cid: CID, patch: pending };
    pending = null;
    timer = null;
    fetch(BASE, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => { /* offline: the cache is used until next time */ });
  }, 400);
}

// Sent on its own and awaited, not through pushUiPatch, which never reads the answer. The
// server refuses an invalid value, and the menu can then show the error.
export async function saveDoneKeep(value: number) {
  const r = await fetch(BASE, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cid: CID, patch: { doneKeep: value } }),
  });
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

// `onRemote` is called for changes that do NOT come from this client. Returns a cleanup.
// EventSource reconnects by itself.
export function subscribeUiState(onRemote: (state: any) => void) {
  let es: EventSource | null = null;
  try {
    es = new EventSource(`${BASE}/stream?cid=${encodeURIComponent(CID)}`);
    es.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg && msg.state && msg.cid !== CID) onRemote(msg.state);
      } catch { /* broken line, ignored */ }
    };
  } catch { /* no EventSource: no live updates, the cache is used */ }
  return () => { try { es && es.close(); } catch { /* ignored */ } };
}
