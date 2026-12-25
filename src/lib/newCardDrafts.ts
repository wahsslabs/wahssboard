// Drafts of new cards. Such a card has no id until it is saved, so every new card that is
// opened gets a random one for its draft, under the project. Only that card writes or
// removes the draft, however many are open in other tabs.
//
// "Create card" offers the latest draft in the project. Restore moves the text to the new
// card's own draft. A banner that is ignored leaves the draft for the next time.
//
// A draft can belong to a card that is still open in another tab. It may then be offered
// twice, but never disappear: if it is removed, the tab that owns it writes it again
// (`storageKey` in CardDetailPanel.tsx).
import { cardKey } from './cardKey.ts';
import { DRAFT_PREFIX, draftEdits, draftTime, persistDraft, readDraft, removeDraft } from './drafts.ts';
import { unsaved, type CardLike, type Edits } from './cardEdits.ts';

// The oldest are dropped when there are more in a project.
export const MAX_NEW_CARDS = 20;

const MARK = '~new-';
const randomId = () => `${MARK}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// The cards of this tab that wait to be written. Their drafts are kept, since they are the
// only copy if the page is reloaded, but not offered: the text is on its way to the file.
const waiting = new Set<string>();

function drafts(project: string): { id: string; savedAt: number }[] {
  const out: { id: string; savedAt: number }[] = [];
  try {
    const start = DRAFT_PREFIX + cardKey(project, MARK);
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(start)) continue;
      const id = key.slice(DRAFT_PREFIX.length), savedAt = readDraft(id)?.savedAt;
      if (!waiting.has(id)) out.push({ id, savedAt: typeof savedAt === 'number' ? savedAt : 0 });
    }
  } catch { /* no storage, no drafts */ }
  return out.sort((a, b) => b.savedAt - a.savedAt);
}

// `blank` is the card before the user has written anything.
export function openNewCard(project: string, blank: CardLike) {
  const id = cardKey(project, randomId());
  let offered: { id: string; edits: Edits; savedAt: number } | null = null;
  for (const draft of drafts(project)) {
    const edits = unsaved(draftEdits(readDraft(draft.id), blank), blank);
    if (Object.keys(edits).length > 0) { offered = { ...draft, edits }; break; }
  }
  // Not if it has got a later text from a tab where it is open.
  const removeOffered = () => { if (offered && draftTime(offered.id) === offered.savedAt) removeDraft(offered.id); };
  let landed = false;
  const write = (edits: Edits) => {
    if (landed) return;
    persistDraft(id, blank, { offer: null, pending: {}, edits });
    for (const old of drafts(project).filter(d => d.id !== id).slice(MAX_NEW_CARDS - 1)) removeDraft(old.id);
  };
  return {
    storageKey: DRAFT_PREFIX + id,
    offered,
    write,
    // Restore: gives the card's changes with the offered text put in. The old draft goes only
    // when the new one is stored. Text that is replaced becomes a draft of its own.
    restore(edits: Edits): Edits {
      if (!offered) return edits;
      const next = { ...edits, ...offered.edits };
      if (Object.keys(edits).some(f => edits[f].value !== next[f].value)) persistDraft(cardKey(project, randomId()), blank, { offer: null, pending: {}, edits });
      write(next);
      if (readDraft(id)) removeOffered();
      return next;
    },
    discardOffered: removeOffered,
    // The write has been sent, and then landed or failed.
    sent() { waiting.add(id); },
    landed() { landed = true; waiting.delete(id); removeDraft(id); },
    failed() { waiting.delete(id); },
  };
}

// ── A write that failed when its panel was closed ──
// Kept here until the project's board shows it, since the board may be closed too.
const failures = new Map<string, string>();
const listeners = new Set<() => void>();
export function subscribeFailures(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
export const failureIn = (project: string): string | null => failures.get(project) ?? null;
export function setFailure(project: string, text: string | null) {
  if (text === null) failures.delete(project); else failures.set(project, text);
  for (const cb of listeners) cb();
}
