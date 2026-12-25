// The changes made in the card panel.
//
// The panel stores ONLY what the user has changed: field → { from, value }. `from` is the
// value in the file when the change began, `value` what the user has written. An untouched
// field is not stored but read from the card, so there is no old value that could be
// written over somebody else's change.
//
// Three rules, and every way into the form goes through the functions here:
// 1. Only changes are stored (`setField` removes one that is undone).
// 2. A write is only sent with the mtime of the reading its fields were compared with
//   (`clashes` compares, cardSave.ts keeps the two together).
// 3. `from` is moved only by `keepMine` (the user picks their version) and by `afterSave`
//   (their own save is settled).

// The fields the panel can change. Size is missing on purpose: it is only shown.
//
// The text of a card is ONE of two fields: `description` when it is on one line,
// `markdown`, the whole text, when it is not. The server only accepts the one that fits the
// file, so a change always says which kind of text it was made in. If the kind has changed
// in the file, that is a clash, and `keepMine` sends the user's text as `markdown`.
export const EDIT_FIELDS = ['title', 'description', 'markdown', 'priority', 'type', 'assigned', 'planned'] as const;
// `from: null` means that the original value is unknown (an old draft). It never equals the
// value in the file, so it is always a clash until the user has chosen.
export type Edit = { from: string | null; value: string };
export type Edits = Record<string, Edit>;
// The card from GET /api/board.
export type CardLike = Record<string, any> | null | undefined;

const fieldValue = (card: CardLike, f: string): string => card?.[f] || '';
export const isMarkdownCard = (card: CardLike): boolean => typeof card?.markdown === 'string';
// A change to a one-line text on a card that is now Markdown: that field is no longer in
// the file, whatever `description` (the preview) happens to be.
const strandedText = (edits: Edits, card: CardLike) => 'description' in edits && isMarkdownCard(card);

// Which field the text is edited in now: a change that has begun decides, otherwise the
// card.
export function textField(card: CardLike, edits: Edits): 'description' | 'markdown' {
  if ('markdown' in edits) return 'markdown';
  if ('description' in edits) return 'description';
  return isMarkdownCard(card) ? 'markdown' : 'description';
}
const pick = (edits: Edits, keep: (f: string) => boolean): Edits =>
  Object.fromEntries(Object.entries(edits).filter(([f]) => keep(f)));

export function shown(card: CardLike, edits: Edits): Record<string, string> {
  return Object.fromEntries(EDIT_FIELDS.map(f => [f, f in edits ? edits[f].value : fieldValue(card, f)]));
}

// The first change sets `from` to the card's value. Writing that value back undoes the
// change.
//
// `pending` is the changes in the card's waiting saves, and `card` then has them applied.
// If the field already waits in a save, the user changes the value of the SAVE, not of the
// file. Writing back the value from before the save is then a change like any other, and
// only the waiting value itself counts as undone, because it is already on its way.
export function setField(edits: Edits, card: CardLike, f: string, value: string, pending: Edits = {}): Edits {
  const p = pending[f];
  if (p) {
    if (value === p.value) return pick(edits, x => x !== f);
    const from = f in edits && edits[f].from !== p.from ? edits[f].from : p.value;
    return { ...edits, [f]: { from: from, value } };
  }
  const from = f in edits ? edits[f].from : fieldValue(card, f);
  return value === from ? pick(edits, x => x !== f) : { ...edits, [f]: { from, value } };
}

// The changes that are not in the file, which is what a save sends.
export function unsaved(edits: Edits, card: CardLike): Edits {
  // Two changes to the text cannot be sent together: `markdown` is the whole text.
  const single = 'markdown' in edits && 'description' in edits ? pick(edits, f => f !== 'description') : edits;
  return pick(single, f => !card || single[f].value !== fieldValue(card, f) || (f === 'description' && strandedText(single, card)));
}

// The fields where the file no longer has the value that the change started from: somebody
// else has changed them. A card that is gone clashes in every field.
export function clashes(edits: Edits, card: CardLike): string[] {
  return Object.keys(unsaved(edits, card)).filter(f => !card || edits[f].from !== fieldValue(card, f) || (f === 'description' && strandedText(edits, card)));
}

// "Keep mine": the user has seen the file's value and picks their own, so the changes now
// start from what they saw. If the text has become Markdown in the file, a one-line text
// moves to `markdown`, the only field the server now takes the text in.
export function keepMine(edits: Edits, card: CardLike): Edits {
  const out: Edits = Object.fromEntries(Object.entries(edits).map(([f, e]) => [f, { ...e, from: fieldValue(card, f) }]));
  if (strandedText(out, card)) {
    if (!('markdown' in out)) out.markdown = { from: fieldValue(card, 'markdown'), value: out.description.value };
    delete out.description;
  }
  return out;
}

// The other button: the clashing fields are dropped, the other changes stay.
export function takeTheirs(edits: Edits, card: CardLike): Edits {
  const clash = clashes(edits, card);
  return pick(edits, f => !clash.includes(f));
}

// The user's own save of `sent` is settled. `landed` is the card the server wrote, or false
// when the save failed.
//
// Landed: a field is dropped if the form still has the sent value. If the user has written
// more in the meantime, the change now starts from what landed. Otherwise their own save
// would be a clash.
//
// Failed: the sent fields are unsaved changes again, with their original `from`. A field
// changed on top of the waiting value gets that `from` back too, and if the user has
// written exactly that value, it is no longer a change.
export function afterSave(edits: Edits, sent: Edits, landed: CardLike | false): Edits {
  const out: Edits = { ...edits };
  for (const [f, s] of Object.entries(sent)) {
    if (landed) {
      if (!(f in out)) continue;
      if (out[f].value === s.value) delete out[f];
      else if (out[f].from === s.value || out[f].from === s.from) out[f] = { ...out[f], from: fieldValue(landed, f) };
    } else if (!(f in out)) out[f] = s;
    else if (out[f].from === s.value) {
      if (out[f].value === s.from) delete out[f];
      else out[f] = { ...out[f], from: s.from };
    }
  }
  return out;
}

// An empty choice or date is sent as null, title and text as they are.
export function toUpdates(sent: Edits): Record<string, string | null> {
  return Object.fromEntries(Object.entries(sent).map(([f, e]) =>
    [f, f === 'title' || f === 'description' || f === 'markdown' ? e.value : (e.value || null)]));
}
