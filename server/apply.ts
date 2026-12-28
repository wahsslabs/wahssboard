// POST /api/apply/:project: a list of operations that is applied as a whole or not at all,
// with ONE write.
//
// The file is read once, every op is applied to the text in memory by the SAME functions
// as the endpoints use (createCardCore, patchCardCore, createHeaderCore), and only when the
// whole list has passed is the result written. So nothing ever has to be rolled back, and
// an error in one op means that NOTHING was saved.
//
// The text is parsed again between the ops, as when an endpoint writes and reads. The id
// of a card never changes, so a later op uses the same id as an earlier one. `$ref` names
// a card that was created earlier in the list.
//
// The archive is written BEFORE PLAN.md: a crash in between leaves the card in both files
// instead of in none.

import { assertProjectFileWritable, readProjectVersion, replaceProjectFile } from './project-file.ts';
import { archivePath } from './archive-file.ts';
import type { Member } from './team.ts';
import { refuseSharedId, withoutShared } from './card-lookup.ts';
import { parsePlan, serializePlan } from './parser.ts';
import { normalizeColumnId, cardsToArchiveProtected } from './board-rules.ts';
import { createCardCore, createHeaderCore } from './create-card.ts';
import { patchCardCore, takenNotice } from './patch-core.ts';
import { cardsTaken } from './section-move.ts';
import { bypassesLock, commentStamp } from './card-changes.ts';
import { POSITION_LAST, FLAG_ALIASES } from './write-fields.ts';

import type { Stats } from 'node:fs';
import type { Card, Column, Plan } from './parser.ts';
import type { Lock } from './lock.ts';
import type { ReqLike } from './card-history.ts';
import type { CreateDeps } from './create-card.ts';
import type { PatchDeps, Taken } from './patch-core.ts';
import { errorBody, message, orList } from './messages.ts';
import type { Coded } from './messages.ts';

// ── Op: one entry of the list ──
//
// The types follow the field lists below (`APPLY_OP_FIELDS`): a field that is added to a
// list but not to the type does not compile, and one that is only in the type is refused
// by `validateOps`.
//
// They describe an op that has PASSED `validateOps`. Only the fields for the place have
// precise types. The others are `unknown`, since createCardCore and patchCardCore check
// them.

/** The fields in `COMMON_EDIT_FIELDS`. */
export interface OpFields {
  title?: unknown;
  body?: unknown;
  column?: unknown;
  position?: 'first' | 'last';
  index?: number;
  section?: unknown;
  type?: unknown;
  value?: unknown;
  size?: unknown;
  assigned?: unknown;
  planned?: unknown;
}
export type AddOp = OpFields & { op: 'add'; ref?: string; title: string; };
export type EditOp = OpFields & { op: 'edit' | 'move'; id: string; withCards?: unknown; appendBody?: unknown; prependBody?: unknown; comment?: unknown; commentKey?: unknown; deleteComment?: unknown; item?: unknown; itemKey?: unknown; itemDone?: unknown; deleteItem?: unknown; markdown?: unknown; markdownKey?: unknown; };
export type RemoveOp = { op: 'archive' | 'delete'; id: string; };
// A section heading has no `section`, since a heading is not in a section, and no other
// fields of a card.
export type HeaderOp = { op: 'header'; ref?: string; title: string; column: unknown; position?: 'first' | 'last'; index?: number; };
export type Op = AddOp | EditOp | RemoveOp | HeaderOp;

// ── What the batch needs and returns ──

/** What the batch borrows from index.ts, the same functions as the endpoints use. */
export interface ApplyDeps {
  columnNotFoundMsg: PatchDeps['columnNotFoundMsg'];
  sectionNotFoundMsg: PatchDeps['sectionNotFoundMsg'];
  findCard: (parsed: Plan, rawId: string) => { cardId: string; foundCard: Card | null; };
  checkCardLocked: (req: ReqLike, projectName: string, cardId: string) => Lock | null;
  lockConflictBody: (req: ReqLike, lock: Lock) => Coded & { forceRefused: boolean; };
  notePendingWriter: (opts: { project: string; cardId: string; req: ReqLike; reason?: string; }) => boolean;
  shouldNotePendingWriter: (req: ReqLike, lock: Lock) => boolean;
  writerFromReq: CreateDeps['writerFromReq'];
  appendEvent: CreateDeps['appendEvent'];
  purgeCard: (project: string, cardId: string) => unknown;
  finishWrite: CreateDeps['finishWrite'];
  appendCardToArchive: (planPath: string, projectName: string, cardRaw: string, from?: Column) => void;
  /** How many cards Done keeps right now (doneKeep() in index.ts). */
  doneKeep: () => number;
}
/** A refused batch: nothing was written. The locks are only there with a 423. */
export type ApplyFail = Coded & { ok: false; status: number; notFound?: boolean; locks?: Lock[]; lock?: Lock; forceRefused?: boolean; };
export type ApplyResult = { index: number; op: string; id: string | null; title: string; column: string | null; };
/** The result of a test run (`dryRun: true`): nothing was written. */
export type ApplyDry = { ok: true; dryRun: true; results: ApplyResult[]; archived: { id: string; title: string; }[]; notices: string[]; };
/** `before` is the text that the batch was applied to. */
export type ApplyWritten = { ok: true; before: string; results: ApplyResult[]; archived: { id: string; title: string; }[]; newStat: Stats; reparsed: Plan; notices: string[]; };
/**
 * `ops` is from the body of the request. The type is true only after `validateOps`, which
 * applyOps runs first.
 */
export interface ApplyOpts {
  path: string;
  projectName: string;
  /** Who can get a card (team.ts). */
  team: Member[];
  ops: Op[];
  req: ReqLike;
  deps: ApplyDeps;
  dryRun?: boolean;
  /** The time of the comments. A queued batch has the time when it was queued. */
  now?: Date;
}

// Not a technical limit, but a protection against a generated file that by mistake changes
// the whole board.
export const MAX_APPLY_OPS = 100;

const OP_TYPES = new Set(['add', 'edit', 'move', 'archive', 'delete', 'header']);
// Ops that make a new card or heading: they have `ref` and no `id`, and a test run must
// never report the id they would have got.
const CREATING_OPS = new Set(['add', 'header']);
// The same list as a type guard.
const isCreatingOp = (op: Op): op is AddOp | HeaderOp => CREATING_OPS.has(op.op);

// The fields that each type of op accepts. An unknown field refuses the whole batch,
// instead of being silently ignored.
//
// ENGLISH ONLY, on purpose. The flags of the CLI have Swedish names too, since people type
// them. A batch is written by programs and has exactly one spelling for each field. The
// other names (FLAG_ALIASES) are only used for a suggestion in the error.
const COMMON_EDIT_FIELDS: Array<keyof OpFields> = ['title', 'body', 'column', 'position', 'index', 'section', 'type', 'value', 'size', 'assigned', 'planned'];
// Only for edit and move: the card must already have a text. On `add` they would be
// accepted and then ignored, since createCardCore does not read them.
const APPEND_PREPEND_FIELDS: Array<'appendBody' | 'prependBody'> = ['appendBody', 'prependBody'];
// Only for edit and move, for the same reason.
const COMMENT_FIELDS: Array<'comment' | 'commentKey' | 'deleteComment'> = ['comment', 'commentKey', 'deleteComment'];
// The checklist items, and the whole text as Markdown.
const ITEM_FIELDS: Array<'item' | 'itemKey' | 'itemDone' | 'deleteItem' | 'markdown' | 'markdownKey'> = ['item', 'itemKey', 'itemDone', 'deleteItem', 'markdown', 'markdownKey'];
export const APPLY_OP_FIELDS: { add: Array<keyof AddOp>; edit: Array<keyof EditOp>; move: Array<keyof EditOp>; archive: Array<keyof RemoveOp>; delete: Array<keyof RemoveOp>; header: Array<keyof HeaderOp>; } = {
  add: ['op', 'ref', ...COMMON_EDIT_FIELDS],
  // Both edit and move, since either can move a heading.
  edit: ['op', 'id', 'withCards', ...APPEND_PREPEND_FIELDS, ...COMMENT_FIELDS, ...ITEM_FIELDS, ...COMMON_EDIT_FIELDS],
  move: ['op', 'id', 'withCards', ...APPEND_PREPEND_FIELDS, ...COMMENT_FIELDS, ...ITEM_FIELDS, ...COMMON_EDIT_FIELDS],
  archive: ['op', 'id'],
  delete: ['op', 'id'],
  header: ['op', 'ref', 'title', 'column', 'position', 'index'],
};

const REF_NAME_RE = /^[A-Za-z0-9_-]+$/;

// ── The place in a batch: one meaning for each name ──
//
//   "position": "first" | "last"   the words
//   "index": N                     1 = the top, counted as `--position N` of the CLI
//
// `position` with a number is refused. It used to count from 0, while the CLI's flag with
// the same name counts from 1. Changing its meaning would silently move the cards of every
// batch already written, so the error says exactly what to write instead. That is also why
// `index` has a name of its own.
const POSITION_WORDS = new Map([['first', 0], ['last', POSITION_LAST]]);

// The error, or null. Exported for the tests.
export function applyPositionWordError(v: any): string | null {
  if (typeof v === 'string' && POSITION_WORDS.has(v)) return null;
  // A number gets the exact replacement: the old N from 0 is N+1 from 1.
  if (Number.isInteger(v) && v >= 0) {
    return `invalid position ${JSON.stringify(v)}: position no longer takes a number. `
      + `Write "index": ${v + 1} for the same place (1 is the top), `
      + `or "position": "first" or "last"`;
  }
  return `invalid position ${JSON.stringify(v)}: position is "first" or "last". `
    + `For a place by number, use "index": N (1 is the top)`;
}

export function applyIndexError(v: any): string | null {
  if (Number.isInteger(v) && v >= 1) return null;
  return `invalid index ${JSON.stringify(v)}. It must be a whole number from 1 (1 is the top)`;
}

// The "Did you mean" for an unknown field: a field of this type of op, or null. Only TEXT
// in the error, the field is refused all the same.
//
//   1. Look up the name among the CLI's other names (`tilldelad` → `assigned`).
//      `Object.hasOwn`, since a parsed JSON file can have `__proto__` as a key.
//   2. Kebab and snake case become camelCase, since step 1 can give the name of a flag
//      (`with-cards`).
//   3. Find it among the fields of the op, in any case. A field that the op does not have
//      is never suggested.
//
// The limit on the length comes first: the regex in step 2 is quadratic on a long row of
// dashes, and would block the server for seconds.
const MAX_SUGGESTION_KEY = 64;
export function opFieldSuggestion(opType: any, key: unknown): string | null {
  if (typeof key !== 'string' || key.length > MAX_SUGGESTION_KEY) return null;
  const allowed = (APPLY_OP_FIELDS as Record<string, readonly string[] | undefined>)[opType];
  if (!allowed) return null;
  const lower = key.toLowerCase();
  const unaliased = Object.hasOwn(FLAG_ALIASES, lower) ? FLAG_ALIASES[lower] : key;
  const camel = unaliased.replace(/[-_]+([A-Za-z0-9])/g, (_, c) => c.toUpperCase());
  const match = allowed.find(f => f.toLowerCase() === camel.toLowerCase());
  return match ?? null;
}

// An error with the number of the op before the text. The code goes along, since the board
// shows the error of a queued batch beside its own description of the op.
//
// validateOps below checks the whole list BEFORE anything changes. A ref must be defined by
// an earlier op.
const inOp = (i: number, op: string, failure: Coded): Coded => ({ ...errorBody(failure), error: `op ${i} (${op}): ${failure.error}` });

export function validateOps(ops: any): { ok: true; } | { ok: false; error: string; } {
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: false, error: 'ops must be a list with at least one operation' };
  }
  if (ops.length > MAX_APPLY_OPS) {
    return { ok: false, error: `too many operations: ${ops.length} (at most ${MAX_APPLY_OPS})` };
  }
  const definedRefs = new Set();
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      return { ok: false, error: `op ${i}: it must be an object` };
    }
    if (!OP_TYPES.has(op.op)) {
      const types = [...OP_TYPES];
      return { ok: false, error: `op ${i}: unknown op '${op.op}'. It should be ${orList(types)}` };
    }
    const allowed = (APPLY_OP_FIELDS as Record<string, readonly string[]>)[op.op];
    for (const key of Object.keys(op)) {
      if (!allowed.includes(key)) {
        const suggestion = opFieldSuggestion(op.op, key);
        return {
          ok: false,
          error: `op ${i} (${op.op}): unknown field '${key}'`
            + (suggestion ? `. Did you mean '${suggestion}'?` : '.')
            + ` Allowed: ${allowed.join(', ')}`,
        };
      }
    }
    // The place, see POSITION_WORDS above. Checked here since the caller would otherwise get a
    // default place and an answer that says that it worked.
    //
    // `null` is refused here but not on POST and PATCH, where it means that the server decides
    // the place. In a batch the caller has written the field on purpose.
    if ('position' in op && 'index' in op) {
      return {
        ok: false,
        error: `op ${i} (${op.op}): give either position or index, not both`,
      };
    }
    if ('position' in op) {
      const positionError = applyPositionWordError(op.position);
      if (positionError) return { ok: false, error: `op ${i} (${op.op}): ${positionError}` };
    }
    if ('index' in op) {
      const indexError = applyIndexError(op.index);
      if (indexError) return { ok: false, error: `op ${i} (${op.op}): ${indexError}` };
    }
    if (CREATING_OPS.has(op.op)) {
      if (typeof op.title !== 'string' || !op.title.trim()) {
        return { ok: false, error: `op ${i} (${op.op}): it needs a title` };
      }
      if (op.ref !== undefined) {
        if (typeof op.ref !== 'string' || !REF_NAME_RE.test(op.ref)) {
          return { ok: false, error: `op ${i} (${op.op}): invalid ref '${op.ref}'. Use letters, digits, - and _` };
        }
        if (definedRefs.has(op.ref)) {
          return { ok: false, error: `op ${i} (${op.op}): the ref '${op.ref}' is already used` };
        }
        definedRefs.add(op.ref);
      }
    } else {
      if (typeof op.id !== 'string' || !op.id) {
        return { ok: false, error: `op ${i} (${op.op}): it needs an id` };
      }
      if (op.id.startsWith('$')) {
        const name = op.id.slice(1);
        if (!definedRefs.has(name)) {
          return { ok: false, error: `op ${i} (${op.op}): no earlier add or header has the ref '$${name}'` };
        }
      }
    }
  }
  return { ok: true };
}

// Turns an op into the body that createCardCore and patchCardCore take. Only fields that are
// in the op are passed on, since they ask whether a field is there.
function opToCoreBody(op: Record<string, any>): Record<string, any> {
  const body: Record<string, any> = {};
  if ('title' in op) body.title = op.title;
  if ('body' in op) body.description = op.body;
  if ('appendBody' in op) body.appendBody = op.appendBody;
  if ('prependBody' in op) body.prependBody = op.prependBody;
  if ('comment' in op) body.comment = op.comment;
  if ('commentKey' in op) body.commentKey = op.commentKey;
  if ('deleteComment' in op) body.deleteComment = op.deleteComment;
  for (const f of ITEM_FIELDS) if (f in op) body[f] = op[f];
  if ('column' in op) body.column = typeof op.column === 'string' ? normalizeColumnId(op.column) : op.column;
  // Both fields become one index from 0. This is the only place that translates them.
  // validateOps has made sure that there is at most one and that it is valid.
  if ('position' in op) body.position = POSITION_WORDS.get(op.position);
  if ('index' in op) body.position = op.index - 1;
  if ('withCards' in op) body.withCards = op.withCards;
  if ('section' in op) body.section = op.section;
  if ('type' in op) body.type = op.type;
  if ('value' in op) body.value = op.value;
  if ('size' in op) body.size = op.size;
  if ('assigned' in op) body.assigned = op.assigned;
  if ('planned' in op) body.planned = op.planned;
  return body;
}

// Runs the whole batch.
//
// `dryRun: true` does everything up to the write and touches neither the disk nor the
// history. Every `ok:false` comes before the write, so a test run gives the same errors as a
// real one. Its only effect is `notePendingWriter`, on purpose: a write that is about to be
// queued but meets a locked card is refused, and the open card should say who wanted to
// write. A client that only asked for a test turns that off (index.ts).
//
// `notFound: true` means that the error depends on what is in the FILE, not on the request.
// During a pause the file can be an older version, and the queue then says so. Errors in the
// content never have it, since waiting does not help.
export function applyOps(opts: ApplyOpts & { dryRun: true }): ApplyFail | ApplyDry;
export function applyOps(opts: ApplyOpts & { dryRun?: false }): ApplyFail | ApplyWritten;
export function applyOps({ path, projectName, team, ops, req, deps, dryRun = false, now = new Date() }: ApplyOpts): ApplyFail | ApplyDry | ApplyWritten {
  const {
    columnNotFoundMsg, sectionNotFoundMsg, findCard, checkCardLocked, lockConflictBody,
    notePendingWriter, shouldNotePendingWriter, writerFromReq, appendEvent, purgeCard, finishWrite,
    appendCardToArchive,
  } = deps;

  const valid = validateOps(ops);
  if (!valid.ok) return { ok: false, status: 400, error: valid.error };

  const was = readProjectVersion(path);
  if (!was) return { ok: false, status: 404, ...message('plan-missing') };
  const original = was.text;

  // ALL cards are looked up and their locks checked BEFORE the first change. One locked card
  // refuses the whole batch, with a list of the locks. `$ref` cards are new and cannot be
  // locked.
  {
    const initialParsed = parsePlan(original);
    const locked = [];
    const missing = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (isCreatingOp(op) || typeof op.id !== 'string' || op.id.startsWith('$')) continue;
      const { cardId, foundCard } = findCard(initialParsed, op.id);
      if (!foundCard) { missing.push(`op ${i}: ${op.id}`); continue; }
      const shared = refuseSharedId(initialParsed, foundCard);
      if (shared) return { ok: false, status: 409, ...inOp(i, op.op, shared) };
      // Asked for each op: another op on the same card meets the lock as usual.
      if (bypassesLock(opToCoreBody(op))) continue;
      const lock = checkCardLocked(req, projectName, cardId);
      if (lock) locked.push({ opIndex: i, cardId, lock });
    }
    // Unknown ids BEFORE the note on the open cards: the batch is refused and nobody is
    // waiting, so "wants to write" would stay on a card for nothing.
    if (missing.length) {
      return { ok: false, status: 400, notFound: true, ...message('cards-unknown', { ids: missing.join('; ') }) };
    }
    for (const { cardId, lock } of locked) {
      // The same condition as for PATCH, DELETE and archive, from index.ts. Not a copy here: it
      // separates a refused --force, where nobody waits, from a client that does wait.
      if (shouldNotePendingWriter(req, lock)) {
        notePendingWriter({ project: projectName, cardId, req, reason: 'APPLY' });
      }
    }
    if (locked.length) {
      // Says that --force was refused. Otherwise it looks like an ordinary lock, and the next
      // try would be --force again.
      const conflict = lockConflictBody(req, locked[0].lock);
      const list = locked.map(l => `${l.cardId} (op ${l.opIndex})`).join('; ');
      return {
        ok: false, status: 423,
        ...(conflict.forceRefused
          ? { ...errorBody(conflict), error: `${conflict.error}. Nothing was saved. Cards: ${list}` }
          : message('cards-locked', { cards: list })),
        locks: locked.map(l => l.lock),
        // The first lock, which the CLI reads for the holder and the time.
        lock: locked[0].lock,
        forceRefused: conflict.forceRefused,
      };
    }
  }

  // The text is the state. refs = $name → the id of the card.
  let text = original;
  const refs: Map<string, string> = new Map();
  const results = [];
  const events = [];
  const purges = [];
  const archiveEntries: { raw: string; from?: Column; }[] = [];
  const notices = [];
  const touchedIds = new Set<string>();
  const takenIn: Taken[] = [];
  const writer = writerFromReq(req);

  const resolveOpId = (rawId: string, parsed: Plan) =>
    findCard(parsed, rawId.startsWith('$') ? refs.get(rawId.slice(1)) ?? '' : rawId);

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const parsed = parsePlan(text);

    if (op.op === 'add') {
      const core = createCardCore({
        path, projectName, parsed, team, body: opToCoreBody(op), req,
        // With `deferWrite: true` only `columnNotFoundMsg` is read.
        deps: ({ columnNotFoundMsg } as CreateDeps), deferWrite: true,
      });
      if (!core.ok) return { ok: false, status: core.status, notFound: Boolean(core.notFound), ...inOp(i, op.op, core) };
      text = core.out;
      const createdId = core.created ? core.created.id : null;
      if (op.ref && createdId) refs.set(op.ref, createdId);
      if (createdId) touchedIds.add(createdId);
      notices.push(...core.notices);
      results.push({ index: i, op: 'add', id: createdId, title: core.title, column: core.created ? core.created.column : null });
      events.push({ project: projectName, cardId: createdId, title: core.title, action: 'create', writer });
      continue;
    }

    // Not in the history, as in POST /api/headers.
    if (op.op === 'header') {
      const core = createHeaderCore({ parsed, projectName, body: opToCoreBody(op), columnNotFoundMsg });
      if (!core.ok) return { ok: false, status: core.status, notFound: Boolean(core.notFound), ...inOp(i, op.op, core) };
      text = core.out;
      if (op.ref) refs.set(op.ref, core.headerId);
      touchedIds.add(core.headerId);
      if (core.taken) takenIn.push(core.taken);
      results.push({ index: i, op: 'header', id: core.headerId, title: core.title, column: core.column });
      continue;
    }

    const { cardId, foundCard } = resolveOpId(op.id, parsed);
    if (!foundCard) {
      return { ok: false, status: 400, notFound: true, ...inOp(i, op.op, message('card-unknown', { id: op.id })) };
    }

    if (op.op === 'edit' || op.op === 'move') {
      const core = patchCardCore({
        parsed, team, cardId, foundCard, body: opToCoreBody(op), projectName,
        deps: { columnNotFoundMsg, sectionNotFoundMsg },
        stamp: commentStamp(req, team, now),
      });
      if (!core.ok) return { ok: false, status: core.status, notFound: Boolean(core.notFound), ...inOp(i, op.op, core) };
      text = core.out;
      // Also the cards that came along with a heading.
      for (const id of core.movedIds) touchedIds.add(id);
      if (core.taken) takenIn.push(core.taken);
      const cardsAfter = parsePlan(text).columns.flatMap(c => c.cards);
      // The title may have changed.
      const after = cardsAfter.find(c => c.id === core.protectedId);
      results.push({ index: i, op: op.op, id: core.protectedId, title: after ? after.title : foundCard.title, column: after ? after.columnId : null });
      if (core.isMove) {
        const moved = new Set(core.movedIds);
        for (const c of cardsAfter) {
          if (moved.has(c.id)) events.push({ project: projectName, cardId: c.id, title: c.title, action: 'move', writer, from: core.fromColId, to: opToCoreBody(op).column });
        }
      }
      if (core.notices && core.notices.length) notices.push(...core.notices);
      if (core.changedFields.length) {
        events.push({
          project: projectName, cardId: core.protectedId, title: after ? after.title : foundCard.title,
          action: 'edit', writer, fields: core.changedFields,
        });
      }
      continue;
    }

    // archive and delete: the card is left out of the layout. The archive is written at the end.
    if (foundCard.isHeader && op.op === 'archive') {
      return { ok: false, status: 400, ...inOp(i, op.op, message('heading-not-archivable')) };
    }
    const sourceColumn = parsed.columns.find(c => c.cards.includes(foundCard));
    const stateMinus = parsed.columns.map(c => ({
      id: c.id,
      cards: c.cards.filter(card => card.id !== cardId).map(card => ({ id: card.id })),
    }));
    text = serializePlan(parsed, stateMinus);
    if (op.op === 'archive') archiveEntries.push({ raw: foundCard.raw, from: sourceColumn });
    results.push({ index: i, op: op.op, id: cardId, title: foundCard.title, column: sourceColumn ? sourceColumn.id : null });
    events.push({ project: projectName, cardId, title: foundCard.title, action: op.op, writer });
    purges.push(cardId);
  }

  // Archives what no longer fits in Done. ALL cards that the batch touched are protected, so
  // that it never archives what it just wrote.
  const archived = [];
  {
    const finalParsed = parsePlan(text);
    const done = finalParsed.columns.find(c => c.id === 'done');
    if (done) {
      const doneCards = done.cards.filter(c => !c.isHeader);
      const { cards: overflow, notices: kept } = withoutShared(finalParsed, cardsToArchiveProtected(doneCards, touchedIds, deps.doneKeep()));
      notices.push(...kept);
      if (overflow.length) {
        const overflowIds = new Set(overflow.map(c => c.id));
        const stateMinus = finalParsed.columns.map(c => ({
          id: c.id,
          cards: c.cards.filter(card => !overflowIds.has(card.id)).map(card => ({ id: card.id })),
        }));
        for (const card of overflow) {
          archived.push({ id: card.id, title: card.title });
          // Logged like autoArchiveOverflow in index.ts, or the card would seem to have disappeared.
          events.push({
            project: projectName, cardId: card.id, title: card.title,
            action: 'archive', writer, auto: true,
          });
          purges.push(card.id);
        }
        // Each card is put first in the archive, so the oldest goes in first.
        archiveEntries.push(...overflow.toReversed().map(card => ({ raw: card.raw })));
        text = serializePlan(finalParsed, stateMinus);
      }
    }
  }

  notices.push(...takenNotices(parsePlan(original).columns, parsePlan(text).columns, takenIn));

  // Refuses a project with two archives, before a test run says that all is well.
  if (archiveEntries.length) archivePath(path);

  if (dryRun) return { ok: true, dryRun: true, results, archived, notices };

  // Here the disk is touched for the first time. The archive first, see the top.
  assertProjectFileWritable(path);
  for (const { raw, from } of archiveEntries) {
    appendCardToArchive(path, projectName, raw, from);
  }
  replaceProjectFile(path, text, was);

  // Only after the write.
  for (const ev of events) appendEvent(ev);
  for (const id of purges) purgeCard(projectName, id);

  const { newStat, reparsed } = finishWrite(path, projectName, req);
  return { ok: true, before: original, results, archived, newStat, reparsed, notices };
}

// One notice per heading that took over cards, about the plan as the batch leaves it: the places
// have changed since the operation, and a card may be back under the heading it had at the start.
//
// The lowest place in a column first: a heading that is added there does not change the places
// above it, so the commands are right one after the other.
function takenNotices(before: Column[], after: Column[], all: Taken[]): string[] {
  const place = (id: string) => after.flatMap(c => c.cards).findIndex(k => k.id === id);
  return [...new Set(all.map(t => t.headerId))].toSorted((a, b) => place(b) - place(a)).flatMap(headerId => {
    const still = new Set(cardsTaken(before, after, headerId));
    // The latest operation knows where the card was.
    const from = new Map(all.filter(t => t.headerId === headerId).flatMap(t => t.cards).map(c => [c.id, c]));
    return takenNotice(after, { headerId, cards: [...from.values()].filter(c => still.has(c.id)) });
  });
}

// The answer to a test run (`check: true`). Two things must not get out:
//
//   - The ids of new cards. A test run makes an id that is never written, and a client that
//     saved it would point at a card that does not exist. A new card has `id: null` and its
//     `ref`, and an op on `$name` reports the name.
//   - `archived`. Every client reads that field as "these cards were archived", so here it
//     is called `wouldArchive`.
/** `ops` is the list as it came in the request. */
export function applyCheckResponse({ project, ops, result }: { project: string; ops: any; result: ApplyDry; }) {
  const results = result.results.map(r => {
    const op = ops[r.index];
    if (CREATING_OPS.has(r.op)) return { ...r, id: null, ref: op.ref ?? null };
    if (typeof op.id === 'string' && op.id.startsWith('$')) return { ...r, id: op.id };
    return r;
  });
  return {
    project,
    check: true,
    results,
    wouldArchive: result.archived,
    ...(result.notices && result.notices.length ? { notices: result.notices } : {}),
  };
}
