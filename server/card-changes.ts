// The fields of a change that are about a new text, a checklist item or a comment: what
// they may contain and what they become. Pure functions. patch-core.ts and
// create-card.ts decide when a change is made and in which order, and card-raw.ts
// writes the lines.

import { fenceMask, parseItemLine } from './checklist-line.ts';
import { disallowedTagsMessage, findRejectableTags, linksToText, sanitizeHtml } from './html-sanitize.ts';
import { bodyRows, encodeStructuralStart } from './parser.ts';
import { addCommentInRaw, addItemInRaw, deleteCommentInRaw, deleteItemInRaw, editCommentInRaw, setItemInRaw, setMarkdownInRaw } from './card-raw.ts';
import { editedMark } from './card-comments.ts';
import { localMinuteString } from './board-rules.ts';
import { writerFromReq } from './card-history.ts';
import { signingAgent } from './team.ts';
import { RESERVED_KEYS, splitFieldLine } from './fields.ts';
import { message } from './messages.ts';
import { stringTypeError } from './write-fields.ts';
import type { CoreFail } from './create-card.ts';
import type { ReqLike } from './card-history.ts';
import type { Member } from './team.ts';
import type { Coded, Message } from './messages.ts';
import type { Card, Column, ColumnOrder, Plan } from './parser.ts';

const refuse = (reason: string | Coded, status = 400): CoreFail => ({ ok: false, status, ...(typeof reason === 'string' ? { error: `${reason}. Nothing was saved` } : reason) });

// ── The lock ──

// Does the change get past the lock on the card? Only a new comment, a new item and a
// ticked item do, and only when the request changes nothing else. A new line touches no
// line that somebody with the card open can be editing, ticking an item only touches
// the box, and the write reads the file again. Any other field in the same request,
// also a `null`, which can mean "clear", brings the lock back. ONE definition for PATCH
// and the batch.
export function bypassesLock(body: Record<string, any>): boolean {
  const fields = Object.keys(body).filter(field => field !== 'mtime').sort().join();
  if (fields === 'comment') return typeof body.comment === 'string';
  if (fields === 'item') return typeof body.item === 'string';
  if (fields === 'item,itemDone') return typeof body.item === 'string' && typeof body.itemDone === 'boolean';
  return fields === 'itemDone,itemKey' && typeof body.itemKey === 'string' && typeof body.itemDone === 'boolean';
}

// ── Card or section heading ──

// No change turns a card into a section heading. A `###` without text and fields IS a
// heading, so it happens when the last of them disappears: a cleared field or text, a
// deleted item or comment, or a move out of Done, which removes Completed. Therefore the
// result is checked and not the fields, in ONE place for every write, also a drag on
// the board. `layout` is the order that was written, and `after` the file read again.
//
// Exception: a `####` with only a title becomes `###`, a heading, when it moves to a
// column without a heading above it (serializePlan in parser.ts).
export function cardToHeading(before: Column[], layout: ColumnOrder[], after: Plan): CoreFail | null {
  const headings = new Set(before.flatMap(c => c.cards).filter(c => c.isHeader || c.headingLevel === 4).map(c => c.id));
  const became = before.some((column, i) => layout.find(c => c.id === column.id)?.cards
    .some((card, j) => after.columns[i]?.cards[j]?.isHeader && !headings.has(card.id)));
  return became ? { ok: false, status: 400, ...message('card-to-heading') } : null;
}

// ── The text ──

// The check for all text that is written on one line: an http(s) link becomes plain
// text, HTML that is not allowed is refused, and the rest is sanitized. A line break
// becomes <br>.
export function cleanText(raw: string): CoreFail | { ok: true; text: string; linked: string; } {
  const linked = linksToText(raw);
  const bad = findRejectableTags(linked);
  return bad.length ? refuse(disallowedTagsMessage(bad)) : { ok: true, text: sanitizeHtml(linked).trim(), linked };
}

/** A new text: the line, the items that come after it, and what to tell the caller. */
export interface NewText { ok: true; text: string; items: string[]; notices: string[]; }

// The same check, and the items at the end of the text become lines of their own: an
// agent writes `--body "Text\n- [ ] a\n- [ ] b"`, and on one line with <br> that would
// not be a checklist. Only an unbroken end is lifted out. With items in the middle of
// the text too, nothing is, since the order would be lost, and the answer says so.
export function newText(raw: string): CoreFail | NewText {
  const clean = cleanText(raw);
  if (!clean.ok) return clean;
  const { text, linked } = clean;
  // The lines as they were written, with their indents. The editor of the board writes
  // lines as <div>, and then the sanitized text has them.
  let looksLikeList = false;
  for (const lines of [linked.split(/\r\n|\r|\n|<br\s*\/?>/i), text.split('<br>')]) {
    const fenced = fenceMask(lines);
    const isItem = (i: number) => !fenced[i] && parseItemLine(lines[i]) !== null;
    let at = lines.length;
    for (let i = at - 1; i >= 0 && (isItem(i) || lines[i].trim() === ''); i--) if (isItem(i)) at = i;
    const middle = lines.slice(0, at).some((_, i) => isItem(i));
    if (middle || at < lines.length) looksLikeList = true;
    if (middle || at === lines.length) continue;
    const lifted = split(text, lines.slice(0, at), lines.slice(at).filter(line => line.trim() !== ''));
    if (lifted) return { ok: true, ...lifted, notices: [] };
  }
  return {
    ok: true, text, items: [],
    notices: looksLikeList ? ['the lines like "- [ ] step" became part of the text. They are made into a checklist when they stand last in it, without formatting that goes across the lines'] : [],
  };
}

// The split only counts when nothing is lost: the parts give the same text as the
// whole, no tag is opened in one and closed in another, and the card is read as one line
// of text with exactly those items below it.
function split(whole: string, above: string[], rows: string[]): { text: string; items: string[]; } | null {
  const text = sanitizeHtml(above.join('\n')).trim();
  const indent = rows.map(row => (/^[ \t]*/.exec(row) as RegExpExecArray)[0])
    .reduce((a, b) => { let n = 0; while (n < a.length && a[n] === b[n]) n++; return a.slice(0, n); });
  const items = rows.map(row => {
    const item = parseItemLine(row.slice(indent.length));
    return item ? itemLine(item.lead, item.done, sanitizeHtml(item.text).trim()) : '';
  });
  const flat = (s: string) => s.replace(/(?:<br>|\s)+/g, ' ').replace(/\[X\]/g, '[x]').trim();
  if (flat([text, ...items].join('<br>')) !== flat(whole)) return null;
  if (![text, ...items].every(balanced)) return null;
  const read = bodyRows(['### x', ...(text ? [encodeStructuralStart(text)] : []), ...items]);
  return read.oneLine && read.items.length === items.length ? { text, items } : null;
}
export const itemLine = (lead: string, done: boolean, text: string) => `${lead}[${done ? 'x' : ' '}] ${text}`;

function balanced(html: string): boolean {
  const open: string[] = [];
  for (const [, close, tag] of html.matchAll(/<(\/?)([a-z]+)>/g)) {
    if (tag === 'br' || tag === 'hr') continue;
    if (!close) open.push(tag);
    else if (open.pop() !== tag) return false;
  }
  return open.length === 0;
}

// ── The whole text as Markdown ──

const MARKDOWN_ALONE = ['description', 'appendBody', 'prependBody', 'item', 'itemKey', 'itemDone', 'deleteItem'];

// `null` is the same as leaving the field out. "" clears the text.
//
// Whoever sends the whole text says which text they have read, with the card's
// `markdownKey`. If the text is another one now (a box was ticked, an item was added),
// nothing is written, since the new text does not know about it. Checked here, so that
// it holds for every way in, and also for a queued write when it is executed.
export function newMarkdown(body: Record<string, any>, card: Pick<Card, 'markdownKey' | 'isHeader'>): CoreFail | { ok: true; markdown: string; } | null {
  const { markdown = null, markdownKey = null } = body;
  if (markdownKey !== null && typeof markdownKey !== 'string') return refuse(stringTypeError('markdownKey', markdownKey));
  if (markdown === null) return markdownKey === null ? null : refuse('markdownKey needs markdown, the whole new text');
  if (typeof markdown !== 'string') return refuse(stringTypeError('markdown', markdown));
  const other = MARKDOWN_ALONE.find(field => (field === 'description' ? field in body : (body[field] ?? null) !== null));
  if (other) return refuse(`markdown is the whole text, so it cannot be combined with ${other}`);
  // A heading has no text and no key, and is refused by the caller with its own message.
  if (!card.isHeader && !markdownKey) return refuse(message('markdown-key-missing'));
  if (!card.isHeader && markdownKey !== card.markdownKey) return refuse(message('markdown-changed'), 409);
  return { ok: true, markdown };
}

// `shown` says whether the caller could read the whole text in the card's `markdown`. On
// a card with one line of text they have only seen that line, and the answer then says
// which other lines disappeared with it.
export function writeMarkdown(raw: string, markdown: string, shown: boolean): CoreFail | { ok: true; raw: string; notices: string[]; } {
  const r = setMarkdownInRaw(raw, markdown);
  if (!r.ok) return { ok: false, status: 400, ...(r.reason === 'field-line' ? message(RESERVED_KEYS.includes(splitFieldLine(r.line)?.rawKey.trim() ?? '') ? 'markdown-reserved-line' : 'markdown-field-line', { line: r.line.trim() }) : message('markdown-not-readable')) };
  const lines = raw.split('\n');
  const { items, shown: rows, kinds } = bodyRows(lines);
  const content = (line: string) => parseItemLine(line)?.text ?? line.trim();
  const left = new Set(r.raw.split('\n').map(content));
  const gone = shown ? [] : rows.filter(i => (items.includes(i) || kinds[i] === 'free') && !left.has(content(lines[i]))).map(i => lines[i].trim());
  return {
    ok: true, raw: r.raw,
    notices: [
      ...(gone.length ? [`these lines on the card were not in the new text, and are gone: ${gone.join(' | ')}`] : []),
      ...(r.hidden.length ? [`these lines are saved in PLAN.md but not shown on the card, because they are an HTML comment first or last in the text: ${r.hidden.join(' | ')}`] : []),
    ],
  };
}

// ── The checklist ──

export type ItemChange =
  | { ok: true; kind: 'add'; text: string; done: boolean; }
  | { ok: true; kind: 'set'; key: string; text?: string; done?: boolean; }
  | { ok: true; kind: 'delete'; key: string; };

// `null` is the same as leaving the field out. The request says what it should be
// (`itemDone: true`), never "toggle", so sending it twice gives the same file.
export function itemChange(body: Record<string, any>): CoreFail | ItemChange | null {
  const { item = null, itemKey = null, itemDone = null, deleteItem = null } = body;
  for (const [field, v] of Object.entries({ item, itemKey, deleteItem })) {
    if (v !== null && (typeof v !== 'string' || v.trim() === '')) return refuse(`${field} must be a string with text in it`);
  }
  if (itemDone !== null && typeof itemDone !== 'boolean') return refuse('itemDone must be true or false');
  if (deleteItem !== null) {
    if (item !== null || itemKey !== null || itemDone !== null) return refuse('deleteItem cannot be combined with item, itemKey or itemDone');
    return { ok: true, kind: 'delete', key: deleteItem };
  }
  if (item === null && itemDone === null) return itemKey === null ? null : refuse('itemKey needs itemDone, or item with the new text');
  if (item === null && itemKey === null) return refuse('itemDone needs itemKey, the key of the item');
  let text: string | undefined;
  if (item !== null) {
    const clean = cleanText(item.replace(/[\u2028\u2029]/g, '\n'));
    if (!clean.ok) return clean;
    if (clean.text === '') return refuse('nothing is left of the item after sanitizing');
    text = clean.text;
  }
  if (itemKey !== null) return { ok: true, kind: 'set', key: itemKey, text, done: itemDone ?? undefined };
  return { ok: true, kind: 'add', text: text as string, done: itemDone === true };
}

const ITEM_FAILURES: Readonly<Record<'unknown-key' | 'has-lines' | 'not-readable', Message & { status: number; }>> = {
  'unknown-key': { status: 409, ...message('item-unknown') },
  'has-lines': { status: 400, ...message('item-has-lines') },
  'not-readable': { status: 400, ...message('item-not-readable') },
};
export const itemFailure = (reason: keyof typeof ITEM_FAILURES): CoreFail => ({ ok: false, ...ITEM_FAILURES[reason] });

export function writeItem(raw: string, change: ItemChange): CoreFail | { ok: true; raw: string; } {
  const r = change.kind === 'add' ? addItemInRaw(raw, change.text, change.done)
    : change.kind === 'set' ? setItemInRaw(raw, change.key, change)
      : deleteItemInRaw(raw, change.key);
  return r.ok ? r : itemFailure(r.reason);
}

// ── The comments ──

/** Who writes the comment and when. Set by the server, never by the client. */
export interface CommentStamp { author: string; at: string; }

/** The board itself is the person. An agent that says who it is (`X-Wahss-Agent`) signs with its own
    id, when the project has an agent with that id. A person at the board or in a terminal never does. */
export function commentStamp(req: ReqLike | null | undefined, team: Member[], when: Date): CommentStamp {
  const writer = writerFromReq(req);
  const author = writer === 'me' ? 'human' : writer === 'terminal' ? writer : signingAgent(team, req?.headers['x-wahss-agent']) ?? writer;
  return { author, at: localMinuteString(when) };
}

export type CommentChange =
  | { kind: 'add'; text: string; }
  | { kind: 'edit'; text: string; key: string; }
  | { kind: 'delete'; key: string; };

// null = none of the comment fields is set. `null` is the same as leaving one out.
export function commentChange(body: Record<string, any>): CoreFail | CommentChange | null {
  const fail = (error: string): CoreFail => ({ ok: false, status: 400, error });
  const { comment = null, commentKey = null, deleteComment = null } = body;
  for (const [field, v] of Object.entries({ comment, commentKey, deleteComment })) {
    if (v !== null && (typeof v !== 'string' || v.trim() === '')) {
      return fail(`${field} must be a non-empty string – nothing was saved.`);
    }
  }
  if (deleteComment !== null) {
    if (comment !== null || commentKey !== null) {
      return fail('deleteComment cannot be combined with comment or commentKey – nothing was saved.');
    }
    return { kind: 'delete', key: deleteComment };
  }
  if (comment === null) {
    return commentKey === null ? null : fail('commentKey needs comment: the new text of that comment – nothing was saved.');
  }
  // The same check as for the text of the card, and one line: U+2028/2029 are line breaks
  // that the sanitizing does not know.
  const clean = cleanText(comment.replace(/[\u2028\u2029]/g, '\n'));
  if (!clean.ok) return clean;
  if (clean.text === '') return fail('nothing is left of the comment after sanitizing – nothing was saved.');
  return commentKey === null ? { kind: 'add', text: clean.text } : { kind: 'edit', text: clean.text, key: commentKey };
}

const COMMENT_FAILURES: Readonly<Record<'unknown-key' | 'unknown-mark' | 'not-readable', Message & { status: number; }>> = {
  'unknown-key': { status: 409, ...message('comment-unknown') },
  'unknown-mark': { status: 400, ...message('comment-unknown-mark') },
  'not-readable': { status: 400, ...message('comment-not-readable') },
};

export function writeComment(raw: string, change: CommentChange, stamp: CommentStamp): CoreFail | { ok: true; raw: string; } {
  const r = change.kind === 'add' ? addCommentInRaw(raw, { ...stamp, mark: null, text: change.text })
    : change.kind === 'edit' ? editCommentInRaw(raw, change.key, change.text, editedMark(stamp.at, stamp.author))
      : deleteCommentInRaw(raw, change.key);
  return r.ok ? r : { ok: false, ...COMMENT_FAILURES[r.reason] };
}
