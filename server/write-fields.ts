// The fields that each write endpoint accepts, in ONE list with two uses:
//
//   1. The server refuses unknown fields (400) from the CLI. Express
//      would silently ignore them.
//   2. The server announces the list in `GET /api/projects`, so that the CLI can stop
//      BEFORE it sends a field that the server does not know.
//
// The CLI runs the code on disk at once, while a running server keeps its old code
// until it is restarted. In between, the CLI can send a field that the server has never
// heard of, and the write would say that it worked without doing what was asked.
//
// NEW FIELDS: add the field here in the SAME commit as the handler that reads it. A
// field that is read but not listed gives 400, on purpose. unit-test.ts and
// e2e-write-test.ts check the list.
//
// Endpoints that the CLI does not call are here too, so that the protection is in place
// if it ever does.

import { message, orList } from './messages.ts';
import type { Message } from './messages.ts';

export const WRITE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  // PUT /api/board/:project, the whole layout from a drag.
  'board.put': ['columns', 'mtime', 'skipAutoArchive'],

  // POST and PATCH /api/cards. `priority` is an older name of `value`.
  'cards.create': [
    'title', 'description', 'column', 'position', 'section',
    'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime',
  ],
  // `withCards` is only for a section heading, and takes its cards along in the move.
  //
  // `appendBody` and `prependBody` add to the EXISTING text on the server, so that nobody
  // has to read the text and send all of it back, which loses what somebody else wrote in
  // between. Not on create, where there is no text to add to.
  'cards.patch': [
    'title', 'description', 'column', 'position', 'section',
    'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime',
    'withCards', 'appendBody', 'prependBody',
    // `comment` adds a comment, or with `commentKey` changes that one. `deleteComment`
    // removes one. The author and the time are not fields, since the server sets them.
    'comment', 'commentKey', 'deleteComment',
    // `item` adds a checklist item. `itemKey` points one out: `itemDone` ticks it and `item`
    // changes its text. `deleteItem` removes one. The keys are in the card's `checklist`.
    'item', 'itemKey', 'itemDone', 'deleteItem',
    // The whole text as it is in the file, and the key of the text that the sender has read.
    'markdown', 'markdownKey',
  ],

  // POST /api/cards/:project/:cardId/archive
  'cards.archive': ['mtime'],

  // POST /api/headers/:project, a section heading. `mtime` is read by withPlan (index.ts)
  // on every endpoint that writes a plan, also where the CLI does not send it.
  'headers.create': ['column', 'title', 'position', 'mtime'],

  // POST /api/columns/:project. `columnId` for an optional built-in column, or `name`
  // (and `before`) for any column (column-ops.ts).
  'columns.create': ['columnId', 'name', 'before', 'mtime'],

  // PATCH /api/columns/:project/:columnId renames an own column.
  'columns.rename': ['name', 'mtime'],

  // POST /api/team adds a person or an agent (team-ops.ts), and PATCH /api/team/:id changes
  // the name. The id never changes. DELETE /api/team/:id removes one, and `giveTo` is who gets the
  // cards outside Done (team-give.ts).
  'team.create': ['kind', 'name', 'id'],
  'team.rename': ['name'],
  'team.delete': ['giveTo'],

  // POST /api/pause/:project (`wahss pause`). `holder` owns the pause, and the same holder
  // extends it.
  'pause.create': ['ttlSeconds', 'holder'],

  // POST /api/doc-title/:project, the title of PLAN.md or the archive. `file` is 'plan'
  // (default) or 'archive'.
  'doc.title': ['title', 'file', 'mtime'],

  // POST /api/plan/:project creates a missing PLAN.md. No fields: the server decides the
  // content.
  'plan.create': [],

  // POST /api/projects (`wahss init`). `dir` is the folder, not the file. Without `name`
  // the name of the folder is used.
  'projects.create': ['dir', 'name'],

  // POST /api/apply/:project, a batch (`wahss apply`). Only the top level is listed here:
  // the fields of each op are nested and depend on its type, and validateOps in apply.ts
  // checks them (APPLY_OP_FIELDS).
  //
  // `check: true` only tests the batch and never writes or queues it. An older server
  // ignores the field from any client but the CLI, and WRITES the batch. Such a
  // client must therefore read `writeFields.apply` in `GET /api/projects` first.
  'apply': ['ops', 'mtime', 'check'],

  // POST /api/repair/:project (`wahss repair`). Without `write: true` it is a preview. With
  // it, `mtime` from the preview is required, also from the CLI.
  'repair': ['write', 'mtime'],

  // POST /api/prune/:project (`wahss prune-archive --write`). No fields: how much is removed is
  // not a choice.
  'prune': [],

  // POST /api/lock and PUT /api/lock/:lockId/refresh.
  'lock.create': ['project', 'cardId', 'locker', 'reason', 'ttlSeconds'],
  'lock.refresh': ['ttlSeconds'],

  // PUT /api/ui-state, settings of the board. Only the board writes them.
  'ui-state.put': ['patch'],
};

// FROZEN: what a server accepted BEFORE it began to announce its fields. It describes the
// past and NEVER changes. The CLI uses it only when the server announces nothing, to
// stop at a field that is newer than the server.
//
// **New fields go in WRITE_FIELDS above, NEVER here.** If this list grows, the CLI thinks
// that an old server accepts a field that it silently ignores.
//
// It is next to WRITE_FIELDS so that whoever changes one sees the other.
export const LEGACY_SERVER_FIELDS = {
  'board.put': ['columns', 'mtime', 'skipAutoArchive'],
  'cards.create': ['title', 'description', 'column', 'position', 'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime'],
  'cards.patch': ['title', 'description', 'column', 'position', 'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime'],
  'cards.archive': ['mtime'],
  'capture.create': ['text', 'column', 'position'],
  'headers.create': ['column', 'title', 'position'],
  'columns.create': ['columnId'],
  'lock.create': ['project', 'cardId', 'locker', 'reason', 'ttlSeconds'],
  'lock.refresh': ['ttlSeconds'],
};

// Endpoints that the server no longer has, but the frozen list above does. unit-test.ts
// fails on one that disappears without being listed here.
export const REMOVED_ENDPOINTS = new Set(['capture.create']);

// The fields in `body` that the endpoint does not know. An unknown endpoint gives an
// empty list: that is an error here and not the caller's, so it must not stop the write.
export function unknownWriteFields(endpoint: string, body: any): string[] {
  const allowed = WRITE_FIELDS[endpoint];
  if (!allowed || !body || typeof body !== 'object') return [];
  return Object.keys(body).filter(k => !allowed.includes(k));
}

// Names that only point something out. Nothing is lost when an endpoint does not read them, and a
// program may send a card back with its `id` and `markdownKey`.
const POINTERS = ['id', 'project', 'cardId', 'markdownKey', 'commentKey', 'itemKey'];
// `body` and `index` are the names in a batch (apply.ts).
const KNOWN_FIELDS = new Set([...Object.values(WRITE_FIELDS).flat(), 'body', 'index']);

// The fields in `body` that ask for something that this endpoint does not do, though another
// one does. Refused for EVERY client: `markdown` on a new card was dropped, and the answer said
// that the card was created. A field that nobody knows is only refused for the CLI (index.ts).
// `null`, "" and `false` ask for nothing.
export function misplacedWriteFields(endpoint: string, body: any): string[] {
  return unknownWriteFields(endpoint, body)
    .filter(k => KNOWN_FIELDS.has(k) && !POINTERS.includes(k) && body[k] !== null && body[k] !== '' && body[k] !== false);
}

// ── Checks of the type, where a wrong type would SILENTLY do something else ──
//
// The text of the error when a text field has the wrong type. Used by every write, so
// that they say the same thing. "or null" since null is accepted too.
export function stringTypeError(fieldName: string, v: any) {
  const type = Array.isArray(v) ? 'array' : typeof v;
  return `${fieldName} must be a string or null (got ${type})`;
}

// The modes that `withPlan` knows. Here and not in index.ts so that it can be tested:
// index.ts starts the server and exports nothing.
//
// An unknown mode THROWS. Falling through to "no check" would let a misspelled mode
// silently turn off the protection against conflicts.
const MTIME_MODES = new Set(['cli-exempt', 'none']);
export function assertMtimeMode(mode: any) {
  if (!MTIME_MODES.has(mode)) {
    throw new Error(
      `unknown mtimeMode: ${JSON.stringify(mode)}. It should be ${orList([...MTIME_MODES].map(m => `'${m}'`))}`,
    );
  }
}

// The error, or null. Leaving the field out and `null` both mean that the server decides
// the place.
export function positionTypeError(v: any): string | null {
  if (v === undefined || v === null) return null;
  if (!(Number.isInteger(v) && v >= 0)) {
    return `invalid position '${v}'. It must be a whole number from 0 (0 is the top)`;
  }
  return null;
}

// "Last in the column". Neither the CLI nor a batch knows how many cards the column has,
// so they send an index far beyond any length and the server limits it. Here since both
// must use the same value.
export const POSITION_LAST = 1_000_000;

// Other names of the CLI's flags, Swedish ones and short forms → the flag that the CLI
// reads. The value is the name of a FLAG, not of a field in a batch.
//
// apply.ts reads it too, to suggest the English field when a batch has one of these
// names ("Did you mean 'assigned'?"). A batch still accepts none of them.
export const FLAG_ALIASES: Readonly<Record<string, string>> = {
  kolumn: 'column',
  varde: 'value',
  värde: 'value',
  prio: 'value',
  prioritet: 'value',
  typ: 'type',
  storlek: 'size',
  planerad: 'planned',
  tilldelad: 'assigned',
  description: 'body',
  beskrivning: 'body',
  titel: 'title',
  projekt: 'project',
  sektion: 'section',
  rubrik: 'section',
  'med-kort': 'with-cards',
};

// The id of a pause's holder. One definition for the server and the CLI: with two, the
// CLI could make an id that the server refuses in the middle of a commit.
export const PAUSE_HOLDER_RE = /^[A-Za-z0-9_-]{8,64}$/;

// `--- ` is how the CLI SHOWS a section heading (`wahss list` writes `--- Title`). It is
// not part of the title: in the file it is `### Title`. Somebody who copies it would get
// a heading that is listed as `--- --- Title`.
//
// Refused instead of removed: removing it would silently change the meaning of a value,
// and the error gives the right one. A card may still start with dashes.
export function headerTitlePrefixError(title: any): Message | null {
  if (typeof title !== 'string' || !title.startsWith('---')) return null;
  const rest = title.replace(/^-+\s*/, '');
  return message('title-dashes', { title: rest });
}
