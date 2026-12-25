// Changes to the title and text of an EXISTING card, made in its raw text.
//
// A change of a field only touches the lines of that field, byte for byte. Every
// other line of the card stays as it was, in the same order: comments, blank lines,
// fields, lists and code blocks. Never rebuild a card from the parsed model: it does
// not carry everything that is in the file, so the rest would silently disappear.
//
// Which lines are text is decided by `bodyRows` in parser.ts, the same definition as
// when the file is read. Nothing here has its own. Field lines are written by
// `ensureMetadataInRaw` and `removeMetadataInRaw`.
//
// Pure functions, raw text in and out. The caller checks and sanitizes the new text
// (card-changes.ts).

import { commentKey, formatCommentLine, parseCommentLine, parseMarks } from './card-comments.ts';
import { itemKeys } from './card-checklist.ts';
import { indentOf, parseItemLine, setItemDone } from './checklist-line.ts';
import { bodyRows, encodeStructuralStart, itemPlaces, parsePlan, readsAsStructure, rowKinds } from './parser.ts';
import { translateFieldLine } from './fields.ts';
import { sameRows } from './line-diff.ts';
import type { CommentLine } from './card-comments.ts';

// The hash marks and the space after them stay, so a `####` card remains one.
export function setTitleInRaw(raw: string, title: string): string {
  const nl = raw.indexOf('\n');
  const heading = nl < 0 ? raw : raw.slice(0, nl);
  const prefix = heading.match(/^#{3,4}\s+/);
  // The block of a card always starts with its heading line (splitColumnBody in parser.ts).
  if (!prefix) throw new Error(`the first line of the card is not a card heading: ${JSON.stringify(heading)}`);
  return prefix[0] + title + (nl < 0 ? '' : raw.slice(nl));
}

// Replaces the ONLY text line, or adds one below the title. A checklist under the text
// is not touched. An empty `text` removes the line. Only for a card without `markdown`
// (the caller refuses others), so there is at most one such line.
export function setTextInRaw(raw: string, text: string): string {
  const lines = raw.split('\n');
  const at = bodyRows(lines).prose[0];
  const row = text.trim() ? [encodeStructuralStart(text.trim())] : [];
  if (at === undefined) lines.splice(1, 0, ...row);
  else lines.splice(at, 1, ...row);
  return lines.join('\n');
}

// Puts `text`, and the checklist items that belong to it (`items`), as a paragraph of
// its own before or after the text of the card. The existing lines are not touched. For
// a card WITH `markdown`, which has at least one shown line.
//
// The place is moved out of an HTML comment: a line inside it would be saved but never
// seen. When that is not possible, because the comment is never closed, the answer is
// null and the caller says so.
//
// The text must not turn an item into text, and every new item must become one: a code
// block that is not closed would swallow them.
export function insertTextInRaw(raw: string, text: string, where: 'before' | 'after', items: string[] = []): ItemResult | null {
  const lines = raw.split('\n');
  const { shown } = bodyRows(lines);
  // `inside[i]` = line i STARTS inside a comment. An empty line at the end also gives the
  // answer for the place after the last line.
  const { inside } = rowKinds([...lines, '']);
  const rows = [encodeStructuralStart(text.trim()), ...items];
  if (where === 'before') {
    let at = shown[0];
    while (inside[at]) at--;
    return withItems(lines.toSpliced(at, 0, ...rows, ''), [...items, ...itemLines(lines)]);
  }
  let at = shown[shown.length - 1] + 1;
  while (at < lines.length && inside[at]) at++;
  if (inside[at]) return null;
  return withItems(lines.toSpliced(at, 0, '', ...rows), [...itemLines(lines), ...items]);
}

// ── Comments (card-comments.ts) ──
//
// Newest first: a new comment goes before the first one, or else directly after the
// last line with text or a field. The order of the lines is the order of the thread.
// The time on the line sorts nothing.
//
// Every change is checked against its own result (`withThread`): the card is read
// again, and the thread must be exactly what was expected. A line that ended up in an
// HTML comment, or is not read back as a comment, is refused instead of invisible.

export type ThreadChange =
  | { ok: true; raw: string; }
  | { ok: false; reason: 'unknown-key' | 'unknown-mark' | 'not-readable'; };

function threadOf(lines: string[]): string[] {
  const { kinds } = rowKinds(lines);
  return lines.filter((_, i) => kinds[i] === 'note');
}

function withThread(after: string[], expected: string[]): ThreadChange {
  return threadOf(after).join('\n') === expected.join('\n') ? { ok: true, raw: after.join('\n') } : { ok: false, reason: 'not-readable' };
}

export function addCommentInRaw(raw: string, comment: CommentLine): ThreadChange {
  const lines = raw.split('\n');
  const { kinds, inside } = rowKinds(lines);
  let at = kinds.indexOf('note');
  if (at < 0) {
    at = 1;
    kinds.forEach((kind, i) => { if (kind === 'text' || kind === 'free' || kind === 'field') at = i + 1; });
    // If the last line of text ends inside an HTML comment, go past it.
    while (at < lines.length && inside[at]) at++;
  }
  const line = formatCommentLine(comment);
  return withThread(lines.toSpliced(at, 0, line), [line, ...threadOf(lines)]);
}

// Replaces or removes exactly the line that the key points at. `change` returns the
// new line, null to remove it, or undefined when the line has a mark that would not
// survive the change.
function changeComment(raw: string, key: string, change: (line: CommentLine) => string | null | undefined): ThreadChange {
  const lines = raw.split('\n');
  const { kinds } = rowKinds(lines);
  const at = lines.findIndex((line, i) => kinds[i] === 'note' && commentKey(line) === key);
  const current = at < 0 ? null : parseCommentLine(lines[at]);
  if (!current) return { ok: false, reason: 'unknown-key' };
  const next = change(current);
  if (next === undefined) return { ok: false, reason: 'unknown-mark' };
  const row = next === null ? [] : [next];
  const nr = kinds.slice(0, at).filter(kind => kind === 'note').length;
  return withThread(lines.toSpliced(at, 1, ...row), threadOf(lines).toSpliced(nr, 1, ...row));
}

// The author and the time stay, and `mark` says who changed it and when. A comment with
// a mark that this version does not know is not changed, since the mark would be lost.
// The same text is no change, and the line stays.
export function editCommentInRaw(raw: string, key: string, text: string, mark: string): ThreadChange {
  return changeComment(raw, key, line => (parseMarks(line.mark).unknown
    ? undefined
    : formatCommentLine(line.text === text ? line : { ...line, text, mark })));
}

export function deleteCommentInRaw(raw: string, key: string): ThreadChange {
  return changeComment(raw, key, () => null);
}

// ── The checklist ──
//
// The items are the text lines that `bodyRows` calls `items`, pointed out by the key
// from card-checklist.ts. Every change reads its result again (`withItems`): unless the
// items are exactly the expected ones, nothing is written.

export type ItemResult =
  | { ok: true; raw: string; }
  | { ok: false; reason: 'unknown-key' | 'has-lines' | 'not-readable'; };

const itemLines = (lines: string[]) => bodyRows(lines).items.map(i => lines[i]);

function withItems(after: string[], expected: string[]): ItemResult {
  return itemLines(after).join('\n') === expected.join('\n') ? { ok: true, raw: after.join('\n') } : { ok: false, reason: 'not-readable' };
}

function findItem(lines: string[], key: string): { at: number; nr: number; } | null {
  const rows = bodyRows(lines);
  const nr = itemKeys(rows.own.map(i => lines[i]), itemPlaces(rows)).indexOf(key);
  return nr < 0 ? null : { at: rows.items[nr], nr };
}

// The box is changed on its own, so ticking an item changes one character.
export function setItemInRaw(raw: string, key: string, change: { done?: boolean; text?: string; }): ItemResult {
  const lines = raw.split('\n');
  const found = findItem(lines, key);
  const item = found && parseItemLine(lines[found.at]);
  if (!found || !item) return { ok: false, reason: 'unknown-key' };
  let line = lines[found.at];
  if (change.text !== undefined && change.text !== item.text) line = `${line.slice(0, item.lead.length + 3)}${item.gap}${change.text}`;
  if (change.done !== undefined) line = setItemDone(line, change.done);
  return withItems(lines.with(found.at, line), itemLines(lines).with(found.nr, line));
}

// Lines indented under the item belong to it, and would become something else without
// it. That is refused.
export function deleteItemInRaw(raw: string, key: string): ItemResult {
  const lines = raw.split('\n');
  const found = findItem(lines, key);
  if (!found) return { ok: false, reason: 'unknown-key' };
  const { kinds } = rowKinds(lines);
  // The nearest line of text: a field in between does not separate them.
  const next = kinds.findIndex((kind, i) => i > found.at && (kind === 'text' || kind === 'free'));
  if (next > 0 && indentOf(lines[next]) > indentOf(lines[found.at])) return { ok: false, reason: 'has-lines' };
  return withItems(lines.toSpliced(found.at, 1), itemLines(lines).toSpliced(found.nr, 1));
}

// Adds lines to the checklist: last in it (after what is indented under the last item)
// or first. Without a checklist they go directly below the text on a card with one
// line of text, and as a paragraph of their own after the text on a Markdown card.
export function addItemRowsInRaw(raw: string, rows: string[], where: 'first' | 'last' = 'last'): ItemResult {
  const lines = raw.split('\n');
  const { items, prose, shown, oneLine, kinds } = bodyRows(lines);
  const { inside } = rowKinds([...lines, '']);
  let at: number;
  let gap: string[] = [];
  if (items.length && where === 'first') at = items[0];
  else if (items.length) {
    const outer = Math.min(...items.map(i => indentOf(lines[i])));
    at = items[items.length - 1] + 1;
    for (let i = at; i < lines.length; i++) {
      if (lines[i].trim() === '') continue;
      if ((kinds[i] !== 'text' && kinds[i] !== 'free') || indentOf(lines[i]) <= outer) break;
      at = i + 1;
    }
  } else if (oneLine) at = prose.length ? prose[0] + 1 : 1;
  else {
    at = shown[shown.length - 1] + 1;
    while (at < lines.length && inside[at]) at++;
    gap = [''];
  }
  const nr = where === 'first' ? 0 : items.length;
  return withItems(lines.toSpliced(at, 0, ...gap, ...rows), itemLines(lines).toSpliced(nr, 0, ...rows));
}

// A new item last, with the list mark of the last one on the outermost level. A number
// is counted up.
export function addItemInRaw(raw: string, text: string, done: boolean): ItemResult {
  const items = itemLines(raw.split('\n'));
  const outer = Math.min(...items.map(indentOf));
  const last = items.filter(line => indentOf(line) === outer).at(-1);
  const lead = (last && parseItemLine(last)?.lead.replace(/\d+/, n => String(Number(n) + 1))) ?? '- ';
  return addItemRowsInRaw(raw, [`${lead}[${done ? 'x' : ' '}] ${text}`]);
}

// ── The whole text, as it is in the file ──

// The lines of the card that a new text must never touch, read by the parser as when
// the file is read. null when the raw text is no longer ONE card.
function frame(raw: string): { rows: string; open: boolean; } | null {
  let plan;
  try { plan = parsePlan(`## Backlog\n${raw}\n`); } catch { return null; }
  const cards = plan.columns.flatMap(c => c.cards);
  if (plan.columns.length !== 1 || cards.length !== 1) return null;
  const lines = cards[0].raw.split('\n');
  const { kinds } = rowKinds(lines);
  return {
    rows: lines.filter((_, i) => kinds[i] === 'heading' || kinds[i] === 'field' || kinds[i] === 'note').join('\n'),
    open: rowKinds([...lines, '']).inside[lines.length],
  };
}

// Is everything around the text the same? A new HTML comment that is never closed would
// hide what is below it.
function sameFrame(before: string, after: string): boolean {
  const [a, b] = [frame(before), frame(after)];
  return a !== null && b !== null && a.rows === b.rows && (a.open || !b.open);
}

export type MarkdownResult =
  | { ok: true; raw: string; hidden: string[]; }
  | { ok: false; reason: 'field-line'; line: string; }
  | { ok: false; reason: 'not-readable'; };

const isRule = (line: string) => rowKinds(['### x', line]).kinds[1] === 'rule';

// Replaces the text of the card with `markdown`, line by line. The lines that are in
// both texts in the same order (line-diff.ts) are not touched, so fields and comments
// between them stay in place. Of the lines that differ between two such lines, the
// first new one takes the place of the first old one, and so on. Any that are left go
// after the last.
//
// A new line that would be read as a heading, a comment or a rule gets a space before
// it: Markdown reads it in the same way. A field line is refused, since an indented one
// is still a field (fields.ts) and would change the fields of the card.
//
// `hidden` is lines first or last in the text that are saved but not shown again: an
// HTML comment.
export function setMarkdownInRaw(raw: string, markdown: string): MarkdownResult {
  const lines = raw.split('\n');
  const { own } = bodyRows(lines);
  const old = own.map(i => lines[i]);
  const next = markdown.replace(/\r\n/g, '\n').split('\n');
  while (next.length && next[0].trim() === '') next.shift();
  while (next.length && next[next.length - 1].trim() === '') next.pop();
  for (const i of [0, next.length - 1]) if (next.length && isRule(next[i])) next[i] = ` ${next[i]}`;
  const pairs = sameRows(old, next);
  const kept = new Set(pairs.map(([, j]) => j));
  for (const [i, line] of next.entries()) {
    if (kept.has(i)) continue;
    if (rowKinds(['### x', translateFieldLine(line)]).kinds[1] === 'field') return { ok: false, reason: 'field-line', line };
    if (readsAsStructure(line) && readsAsStructure(` ${line}`) === false && !isRule(line) && !parseItemLine(line)) next[i] = ` ${line}`;
  }
  // `put[i]` is the lines that replace line i, or come after it when it stays. Without a
  // line before them they go at the top, in `first`.
  const put = new Map<number, number[]>(own.map(i => [i, []]));
  const first: number[] = [];
  let [i, j] = [0, 0];
  for (const [nextI, nextJ] of [...pairs, [old.length, next.length]]) {
    for (; j < nextJ; j++) (put.get(own[i < nextI ? i++ : i - 1]) ?? first).push(j);
    if (nextI < old.length) put.get(own[nextI])!.push(nextJ);
    [i, j] = [nextI + 1, nextJ + 1];
  }
  const after: string[] = [];
  const at: number[] = [];
  const write = (rows: number[]) => { for (const k of rows) { at[k] = after.length; after.push(next[k]); } };
  for (const [k, line] of lines.entries()) {
    if (k === (own[0] ?? 1)) write(first);
    const rows = put.get(k);
    if (rows) write(rows);
    else after.push(line);
  }
  if (lines.length === 1) write(first);
  if (!sameFrame(raw, after.join('\n'))) return { ok: false, reason: 'not-readable' };
  // Read again: the text of the card must be the lines that were sent, except an HTML
  // comment at the edge.
  const read = new Set(bodyRows(after).own);
  const hidden = next.filter((line, k) => !read.has(at[k]) && line.trim() !== '');
  const shown = at.filter(k => read.has(k)).length;
  return shown === read.size ? { ok: true, raw: after.join('\n'), hidden } : { ok: false, reason: 'not-readable' };
}
