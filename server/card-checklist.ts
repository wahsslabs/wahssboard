// The checklist of a card as the API shows it, and the key that points out an item.
//
// The key is made from the TEXT of the item, without the box, and is never in the
// file. It therefore survives that somebody ticks the item, so two clicks at the
// same time do not conflict. When the text changes the key no longer fits, and
// somebody who read an older version hits nothing instead of the wrong item.
//
// When several items have the same text, the text is not enough. The key is then
// made from the number in order, the text and the WHOLE body with empty boxes: if
// one of them is removed, or something around them moves, all their keys are new.
//
// A tab and the queue can hold a key over an upgrade. If the new version makes the keys in
// another way, the old one fits nothing, and the answer says that the item has changed.

import { createHash } from 'node:crypto';
import { findRejectableTags, sanitizeHtml } from './html-sanitize.ts';
import { indentOf, parseItemLine, setItemDone } from './checklist-line.ts';

export interface ChecklistItem {
  key: string;
  /** Safe HTML, like all text of a card. */
  text: string;
  done: boolean;
  /** How many items this one is indented under. */
  depth: number;
  /** The index of the line in the card's `markdown`, or null when the card has none. */
  row: number | null;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

// The key of the whole text (`markdownKey`). Whoever replaces the text sends the
// key of the text they read (newMarkdown in card-changes.ts). The boxes count here,
// unlike in the key of an item: ticking one changes the text.
export const textKey = (body: string[]) => hash(body.join('\n'));

// A body longer than this goes into the keys as its own hash. Otherwise all of it would be gone
// through once for every item with the same text.
const LONG = 1000;

// `body` is the lines of the body (`own` from `bodyRows`), `at` the items' indexes in it.
export function itemKeys(body: string[], at: number[]): string[] {
  const texts = at.map(i => parseItemLine(body[i])?.text ?? '');
  const count = new Map<string, number>();
  for (const text of texts) count.set(text, (count.get(text) ?? 0) + 1);
  const seen = new Map<string, number>();
  let whole: string | null = null;
  return texts.map(text => {
    if (count.get(text) === 1) return hash(text);
    const nr = (seen.get(text) ?? 0) + 1;
    seen.set(text, nr);
    if (whole === null) {
      whole = body.map(line => setItemDone(line, false)).join('\n');
      if (whole.length > LONG) whole = hash(whole);
    }
    return hash(`${nr}\n${text}\n${whole}`);
  });
}

// Sanitizing removes a tag that is not allowed. `Add a <table>` would be shown as
// `Add a`, and somebody who edited the item would write back what they saw. A text
// that the write path would refuse is therefore shown character by character.
const escape = (text: string) => text.replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const safeText = (text: string) => sanitizeHtml(findRejectableTags(text).length ? escape(text) : text);

export function readChecklist(body: string[], at: number[], rows: boolean): ChecklistItem[] {
  const keys = itemKeys(body, at);
  const over: number[] = [];
  return at.flatMap((i, k) => {
    const item = parseItemLine(body[i]);
    if (!item) return [];
    const indent = indentOf(body[i]);
    while (over.length && over[over.length - 1] >= indent) over.pop();
    const depth = over.length;
    over.push(indent);
    return [{ key: keys[k], text: safeText(item.text), done: item.done, depth, row: rows ? i : null }];
  });
}
