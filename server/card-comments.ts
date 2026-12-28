// Comments on cards: the grammar of the line, the key and the form in the API.
//
//   > - **2026-12-23 14:05 code:** Text on one line, <br> for a line break
//   > - **2026-12-23 14:05 code (edited 2026-12-24 09:12 human):** Text
//
// The line is a permanent file format. An older version must be able to read what a
// newer one wrote, so the part that may grow is open and the rest is strict:
//
//   time    WRITTEN as the server's local time to the minute. Seconds and zone
//           (`14:05:30`, `14:05+01:00`, `14:05Z`) are read, and `at` is the text
//           as it stands
//   author  a strict id (AUTHOR below). A freer form would turn an ordinary quote,
//           `> - **2026-12-23 14:05 Robin Berg:** …`, into a comment
//   mark    marks separated by `; `. Read openly: a mark that this version does
//           not know still makes the line a comment, and does not hide one that
//           it knows. Only WRITTEN as `edited <time> <id>`
//
// Whether a line of a card is a comment is decided in one place, `rowKinds` in
// parser.ts. This module says how ONE line is read. Which lines may be replaced,
// added and removed: card-raw.ts.

import { createHash } from 'node:crypto';
import { sanitizeHtml } from './html-sanitize.ts';

const STAMP = '\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}(?::\\d{2})?(?:Z|[+-]\\d{2}:\\d{2})?';
// Also the form of the ids in the list of people and agents (team.ts), so that every one of them
// can be the author of a comment.
export const AUTHOR = '[a-z][a-z0-9._-]{0,31}';
const COMMENT_RE = new RegExp(`^> - \\*\\*(${STAMP}) (${AUTHOR})(?: \\(([^()*]+)\\))?:\\*\\* (\\S.*)$`);
const EDITED_RE = new RegExp(`^edited (${STAMP}) (${AUTHOR})$`);

/** The parts of a comment line as they are in the file. `mark` is what is in the parentheses. */
export interface CommentLine {
  at: string;
  author: string;
  mark: string | null;
  text: string;
}

/** The comment as the API shows it. The text is sanitized, like all text of a card. */
export interface CardComment {
  key: string;
  at: string;
  author: string;
  text: string;
  edited?: { at: string; author: string; };
}

export function parseCommentLine(line: string): CommentLine | null {
  const m = COMMENT_RE.exec(line);
  return m ? { at: m[1], author: m[2], mark: m[3] ?? null, text: m[4] } : null;
}

export function formatCommentLine({ at, author, mark, text }: CommentLine): string {
  return `> - **${at} ${author}${mark === null ? '' : ` (${mark})`}:** ${text}`;
}

export function editedMark(at: string, author: string): string {
  return `edited ${at} ${author}`;
}

// The marks in the parentheses: the one this version writes (`edited`), and whether
// there is something it does not know.
export function parseMarks(mark: string | null): { edited: { at: string; author: string; } | null; unknown: boolean; } {
  const marks = mark === null ? [] : mark.split('; ').map(text => EDITED_RE.exec(text));
  const edited = marks.find(m => m !== null);
  return { edited: edited ? { at: edited[1], author: edited[2] } : null, unknown: marks.includes(null) };
}

// The key that points out a comment. It is made from the WHOLE line and is never in
// the file: when the line changes in any way it gets a new key, so somebody who
// read an older version hits nothing instead of the wrong line. Two identical lines
// have the same key and are interchangeable.
export function commentKey(line: string): string {
  return createHash('sha256').update(line).digest('hex').slice(0, 12);
}

export function readComment(line: string): CardComment | null {
  const c = parseCommentLine(line);
  if (!c) return null;
  const { edited } = parseMarks(c.mark);
  return { key: commentKey(line), at: c.at, author: c.author, text: sanitizeHtml(c.text), ...(edited ? { edited } : {}) };
}
