// Drafts of the card panel in localStorage (`wahss-draft:<project>:<cardId>`): the card's values as
// flat fields, and `from`, the starting value of each changed field (lib/cardEdits.ts).
//
// Everything is in try/catch, because localStorage can be turned off, full or blocked. The
// panel then has no drafts, but never throws in an effect.
import { readStored } from './cardKey.ts';
import { SWEDISH_VALUE_WORDS, englishValue } from './fieldValues.ts';

import { EDIT_FIELDS, unsaved, afterSave, type Edits, type CardLike } from './cardEdits.ts';

// The names and the order are a contract with drafts already stored in a browser, and with
// a tab that runs older code.
export const DRAFT_FIELDS = ['title', 'description', 'priority', 'type', 'assigned', 'size', 'planned', 'markdown'];

export const DRAFT_PREFIX = 'wahss-draft:';
const keyFor = (id: string) => `${DRAFT_PREFIX}${id}`;

// A draft from before the values became English has Swedish words in priority and assigned.
// The panel would show them as unknown values and offer a draft that is equal to the card.
// Only words in the table are changed. An unknown value stays exactly as it is, because the
// server sends it so: `englishValue` alone would make it lower case, and it would differ
// from the card. `from` is translated too, otherwise every such draft would be a clash.
const KNOWN_WORDS = new Set(Object.values(SWEDISH_VALUE_WORDS));
function translateWords(values: Record<string, any>) {
  for (const f of ['priority', 'assigned']) {
    if (typeof values[f] !== 'string') continue;
    const en = englishValue(values[f]);
    if (KNOWN_WORDS.has(en)) values[f] = en;
  }
}
function translateDraft(draft: Record<string, any>): Record<string, any> {
  translateWords(draft);
  if (draft.from && typeof draft.from === 'object') translateWords(draft.from);
  return draft;
}

export function readDraft(id: string | null | undefined): Record<string, any> | null {
  if (!id) return null;
  try {
    const raw = readStored(DRAFT_PREFIX, id);
    if (!raw) return null;
    const draft = JSON.parse(raw);
    return draft && typeof draft === 'object' ? translateDraft(draft) : null;
  } catch {
    return null;
  }
}

// A new format is not used for the draft: a tab with older code would show an empty form to
// restore. `from` is an addition to the flat fields it can read.

// The changes in a draft. With `from`, the draft says itself which fields are changed. In
// an older draft every field that differs from the card counts, with an unknown starting
// value (`from: null`). That is always a clash, so the text is neither thrown away nor
// written until the user has chosen. A field that the draft does not have is not a change.
export function draftEdits(draft: Record<string, any> | null | undefined, card: CardLike): Edits {
  const out: Edits = {};
  if (!draft) return out;
  const from = draft.from && typeof draft.from === 'object' ? draft.from as Record<string, unknown> : null;
  for (const f of EDIT_FIELDS) {
    if (typeof draft[f] !== 'string') continue;
    if (from) {
      if (f in from) out[f] = { from: typeof from[f] === 'string' ? from[f] as string : null, value: draft[f] };
    // The panel could not change the size when drafts had no `from`.
    } else if (f !== 'size' && draft[f] !== (card?.[f] || '')) {
      out[f] = { from: null, value: draft[f] };
    }
  }
  return out;
}

// Writes the card's values with the changes applied, and their starting values. `savedAt`
// is kept when an existing draft is rewritten: the banner shows when the text was written.
export function saveDraft(id: string | null | undefined, card: CardLike, edits: Edits, savedAt: number = Date.now()) {
  if (!id) return;
  try {
    const draft: Record<string, any> = { savedAt };
    for (const f of DRAFT_FIELDS) {
      // Only a card that has a Markdown text gets that field.
      if (f === 'markdown' && !(f in edits) && typeof card?.markdown !== 'string') continue;
      draft[f] = f in edits ? edits[f].value : (card?.[f] || '');
    }
    draft.from = Object.fromEntries(Object.entries(edits).map(([f, e]) => [f, e.from]));
    localStorage.setItem(keyFor(id), JSON.stringify(draft));
  } catch { /* no storage, no draft */ }
}

// The panel's draft of a card: the offered draft that the user has not decided about, what
// waits in saves, and what is unsaved in the form. In that order, so that the latest text
// wins per field. If there is none of them the draft is removed. `card` is the card as the
// panel sees it.
//
// The card can be open in another tab, with the same key. `known` is the time (`draftTime`)
// of the draft that this panel read or wrote. If something else is there now it belongs to
// another tab, and a panel without unsaved text of its own leaves it alone. The draft gets
// a new time only when the panel has text of its own, so the other tab recognizes its
// draft. Returns the time of what is stored afterwards. Without `known` nothing is
// compared.
export function persistDraft(id: string | null | undefined, card: CardLike, { offer, pending, edits, known }: { offer: Edits | null; pending: Edits; edits: Edits; known?: number | null }): number | null {
  const own = unsaved(edits, card);
  const hasOwn = Object.keys(own).length > 0;
  const now = draftTime(id);
  if (known !== undefined && !hasOwn && now !== known) return known;
  const all: Edits = { ...(offer || {}), ...pending, ...own };
  if (Object.keys(all).length > 0) saveDraft(id, card, all, hasOwn ? undefined : now ?? undefined);
  else removeDraft(id);
  return draftTime(id);
}

// When the stored draft was written, or null.
export function draftTime(id: string | null | undefined): number | null {
  const time = readDraft(id)?.savedAt;
  return typeof time === 'number' ? time : null;
}

// A save of `sent` has landed as `card`. The same rule as for the changes in the panel
// (cardEdits.afterSave): a field with the value that landed is removed, and one with a text
// written after the save stays and starts from what landed.
export function dropLanded(id: string | null | undefined, sent: Edits, card: CardLike) {
  const draft = readDraft(id);
  if (!draft) return;
  const left = afterSave(draftEdits(draft, card), sent, card || {});
  if (Object.keys(left).length === 0) removeDraft(id);
  else saveDraft(id, card, left, typeof draft.savedAt === 'number' ? draft.savedAt : undefined);
}

// The card has a new id, from a repair.
export function moveDraft(from: string, to: string) {
  try {
    const raw = readStored(DRAFT_PREFIX, from);
    if (raw === null) return;
    localStorage.setItem(keyFor(to), raw);
    localStorage.removeItem(keyFor(from));
  } catch { /* no storage */ }
}

export function removeDraft(id: string | null | undefined) {
  if (!id) return;
  try { localStorage.removeItem(keyFor(id)); } catch { /* no storage */ }
}
