// Creates a card. Used by POST /api/cards and by the `add` op of a batch (apply.ts), so
// that both do the same. What only index.ts has comes in `deps`, since importing it would
// be a cycle.

import { replaceProjectFile } from './project-file.ts';
import { parsePlan, serializePlan, newCardRaw, ID_KEY, mintCardId } from './parser.ts';
import { findTitleTags, titleTagsMessage } from './html-sanitize.ts';
import { newText } from './card-changes.ts';
import {
  defaultInsertPos, defaultAddPlacement, sectionInsertPos, listSectionTitles,
  VALID_TYPES, VALID_PRIORITIES, VALID_SIZES,
  isValidPlannedDate, normalizeColumnId, stripStatusEmojiFromTitle, localDateString, defaultTargetColumn,
} from './board-rules.ts';
import { canonicalFieldValue } from './fields.ts';
import { assigneeId, unknownAssignee } from './team.ts';
import type { Member } from './team.ts';
import { positionTypeError, stringTypeError, headerTitlePrefixError } from './write-fields.ts';
import { takenBy } from './patch-core.ts';

import type { Stats } from 'node:fs';
import type { Card, Column, Plan } from './parser.ts';
import type { ReadVersion } from './project-file.ts';
import type { ReqLike } from './card-history.ts';
import type { Taken } from './patch-core.ts';
import { message, orList, SIZES_TEXT } from './messages.ts';
import type { Coded } from './messages.ts';

/**
 * A refused request. `notFound`: the error depends on what is in the file and not on the
 * request. During a pause the file can be an older version, so the queue then says so.
 */
export type CoreFail = Coded & { ok: false; status: number; notFound?: boolean; };
export type Created = { id: string; column: string; position: number; };
/** `deferWrite: true`: the text is returned and the caller writes it. */
export type CreateDeferred = { ok: true; deferred: true; out: string; title: string; created: Created | null; notices: string[]; };
export interface CreateWritten {
  ok: true;
  newStat: Stats;
  reparsed: Plan;
  archived: { id: string; title: string; }[];
  created: Created | null;
  createdCard: Card | null;
  columns: object[];
  notices: string[];
}
/** What index.ts lends out. With `deferWrite: true` only `columnNotFoundMsg` is used. */
export interface CreateDeps {
  autoArchiveOverflow: (planPath: string, projectName: string, protectedCardId?: string | null, writer?: string) => { plan: string; archived: { id: string; title: string; }[]; notices?: string[]; };
  appendEvent: (event: Record<string, unknown>) => unknown;
  writerFromReq: (req: ReqLike) => string;
  finishWrite: (path: string, projectName: string, req: ReqLike) => { newStat: Stats; reparsed: Plan; };
  columnNotFoundMsg: (projName: string, requestedCol: string, parsed: Plan) => Coded;
  columnsToJson: (columns: Column[]) => object[];
}
/** `body` is the body of the request, without types: every field is checked here. */
export interface CreateOpts {
  path: string;
  projectName: string;
  parsed: Plan;
  /** Who can get the card (team.ts). */
  team: Member[];
  body: Record<string, any>;
  req: ReqLike;
  deps: CreateDeps;
  deferWrite?: boolean;
  /** The file that `parsed` is from. The caller that writes itself does not need it here. */
  was?: ReadVersion;
}

// A card to put in the parsed plan so that `serializePlan` writes it. The fields that the
// parser derives from the raw text are empty and never read: the answer is made from a new
// reading of the file.
export function insertionCard({ id, columnId, title, description, metadata, raw, isHeader }: { id: string; columnId: string; title: string; description: string; metadata: Record<string, string>; raw: string; isHeader: boolean; }): Card {
  return {
    id,
    columnId,
    headingLevel: 3,
    title,
    description,
    rawDescription: '',
    markdown: null, markdownKey: null,
    checklist: [],
    comments: [],
    metadata,
    priority: null,
    size: null,
    type: null,
    assigned: null,
    added: null,
    planned: null,
    started: null,
    done: null,
    isHeader,
    raw,
    warnings: [],
    warningCodes: [],
  };
}

// A field that is SET but not a string is refused, never silently dropped, as in PATCH
// (patch-core.ts). Otherwise `planned: 20260830` as a number would create a card without
// its date and say that it worked.
//
// Leaving it out, `null` and an empty string all mean "do not set the field": on a new card
// there is nothing to clear.
function optionalString(v: any, fieldName: string): { ok: true; value: string | null; } | CoreFail {
  if (v === undefined || v === null || v === '') return { ok: true, value: null };
  if (typeof v !== 'string') {
    return { ok: false, status: 400, error: stringTypeError(fieldName, v) };
  }
  return { ok: true, value: v };
}

// Never throws for invalid input: the caller turns the result into an answer.
export function createCardCore(opts: CreateOpts & { deferWrite: true }): CoreFail | CreateDeferred;
export function createCardCore(opts: CreateOpts & { deferWrite?: false; was: ReadVersion; }): CoreFail | CreateWritten;
export function createCardCore({
  path, projectName, parsed, team, body, req, deps, deferWrite = false, was,
}: CreateOpts): CoreFail | CreateDeferred | CreateWritten {
  const {
    autoArchiveOverflow, appendEvent, writerFromReq, finishWrite,
    columnNotFoundMsg, columnsToJson,
  } = deps;

  let title = typeof body.title === 'string' ? stripStatusEmojiFromTitle(body.title) : '';
  if (!title) return { ok: false, status: 400, ...message('title-empty') };

  // A title is plain text, and tags in it are never rendered.
  const titleTags = findTitleTags(title);
  if (titleTags.length) return { ok: false, status: 400, ...titleTagsMessage(titleTags) };

  // HTML that is not allowed is refused. Removing it silently would join the text around it.
  const dRes = optionalString(body.description, 'description');
  if (!dRes.ok) return dRes;
  // The items at the end of the text become lines below it.
  const text = newText(dRes.value ?? '');
  if (!text.ok) return text;

  // Every field that is accepted (WRITE_FIELDS) has its type checked here or below.
  let priority = null, type = null, size = null;

  const vRes = optionalString(body.value !== undefined ? body.value : body.priority, 'value');
  if (!vRes.ok) return vRes;
  if (vRes.value) {
    // Both languages are accepted, and the English word is stored.
    const p = canonicalFieldValue('Value', vRes.value);
    if (p === null) return { ok: false, status: 400, error: `unknown value '${vRes.value}'. It should be ${orList(VALID_PRIORITIES)}` };
    priority = p;
  }

  const tRes = optionalString(body.type, 'type');
  if (!tRes.ok) return tRes;
  if (tRes.value) {
    const t = tRes.value.toLowerCase();
    if (!VALID_TYPES.includes(t)) return { ok: false, status: 400, error: `unknown type '${tRes.value}'. It should be ${orList(VALID_TYPES)}` };
    type = t;
  }

  const sRes = optionalString(body.size, 'size');
  if (!sRes.ok) return sRes;
  if (sRes.value) {
    const s = sRes.value.toLowerCase();
    if (!VALID_SIZES.includes(s)) return { ok: false, status: 400, error: `unknown size '${sRes.value}'. It should be ${SIZES_TEXT}` };
    size = s.toUpperCase();
  }

  let planned = null;
  const pRes = optionalString(body.planned, 'planned');
  if (!pRes.ok) return pRes;
  if (pRes.value) {
    if (!isValidPlannedDate(pRes.value)) return { ok: false, status: 400, error: `the planned date '${pRes.value}' is not a date. Write it as YYYY-MM-DD` };
    planned = pRes.value.trim();
  }

  let assigned = null;
  const aRes = optionalString(body.assigned, 'assigned');
  if (!aRes.ok) return aRes;
  if (aRes.value) {
    // An id or a name from the team. The id is stored.
    const a = assigneeId(team, aRes.value);
    if (a === null) return { ok: false, status: 400, error: unknownAssignee(team, aRes.value) };
    assigned = a;
  }

  // The place. The old column ids are translated here too, for callers that are not a route.
  const cRes = optionalString(body.column, 'column');
  if (!cRes.ok) return cRes;
  const secRes = optionalString(body.section, 'section');
  if (!secRes.ok) return secRes;
  const positionError = positionTypeError(body.position);
  if (positionError) return { ok: false, status: 400, error: positionError };
  if (typeof body.column === 'string') body.column = normalizeColumnId(body.column);
  const explicitColumn = typeof body.column === 'string' && body.column !== '';
  const explicitPosition = typeof body.position === 'number' && body.position >= 0;
  // `section` and `position` answer the same question in two ways, so both at once is an
  // error. So is an empty section: falling back to the default place would silently put the
  // card somewhere else.
  if (typeof body.section === 'string' && body.section.trim() === '') {
    return { ok: false, status: 400, error: 'section needs the title of a heading, not only spaces' };
  }
  const explicitSection = typeof body.section === 'string' && body.section !== '';
  if (explicitSection && explicitPosition) {
    return { ok: false, status: 400, error: 'give either section or position, not both' };
  }
  let placementTop = false;
  let targetColumnId;
  if (explicitColumn) {
    targetColumnId = body.column;
  } else if (!explicitPosition && !explicitSection) {
    const hasDiscovery = parsed.columns.some(c => c.id === 'discovery');
    const placement = defaultAddPlacement(type, hasDiscovery);
    targetColumnId = placement.column;
    placementTop = placement.top;
  } else {
    // A place without a column: headings are nearly always in Backlog.
    targetColumnId = 'backlog';
  }
  // The file may have only own columns. An EXPLICIT column that does not exist is still an
  // error.
  if (!explicitColumn) targetColumnId = defaultTargetColumn(targetColumnId, parsed.columns.map(c => c.id));

  const targetCol = parsed.columns.find(c => c.id === targetColumnId);
  if (!targetCol) return { ok: false, status: 400, notFound: true, ...columnNotFoundMsg(projectName, targetColumnId, parsed) };
  if (!targetCol.writable) return { ok: false, status: 400, ...message('column-read-only', { column: targetColumnId }) };

  // A misspelled section never falls back to the default place: the card would end up
  // somewhere the caller does not expect.
  let sectionPos = null;
  if (explicitSection) {
    sectionPos = sectionInsertPos(targetCol.cards, body.section);
    if (sectionPos === null) {
      const titles = listSectionTitles(targetCol.cards);
      return {
        ok: false, status: 400, notFound: true,
        error: titles.length
          ? `there is no section heading "${body.section}" in ${targetColumnId}. Headings there: ${titles.map(t => `"${t}"`).join(', ')}`
          : `there is no section heading "${body.section}". The column ${targetColumnId} has no headings`,
      };
    }
  }

  const today = localDateString();
  const metadata: Record<string, string> = {};
  if (priority) metadata['Value'] = priority;
  if (size) metadata['Size'] = size;
  if (type) metadata['Type'] = type;
  if (assigned) metadata['Assigned'] = assigned;
  metadata['Added'] = today;
  if (planned) metadata['Planned'] = planned;
  if (targetColumnId === 'doing') metadata['Started'] = today;
  if (targetColumnId === 'done') metadata['Completed'] = today;
  // The id is made HERE, once, and stored in the file. It is never derived from the title or
  // the date, so it neither changes with the title nor is reused by a later card. The client
  // cannot set it: no field for it exists in write-fields.ts. Last, so that it is not in the
  // way when somebody reads the fields.
  metadata[ID_KEY] = mintCardId();

  const newCardSeed = {
    headingLevel: 3,
    title,
    description: text.text,
    items: text.items,
    metadata,
  };
  const newRaw = newCardRaw(newCardSeed);

  const requested = explicitPosition
    ? Math.min(body.position, targetCol.cards.length)
    : sectionPos !== null
      ? sectionPos
      : (placementTop ? 0 : defaultInsertPos(targetColumnId, targetCol.cards));

  const tempId = `__new__${Date.now()}__${Math.random().toString(36).slice(2, 8)}`;
  targetCol.cards.splice(requested, 0, insertionCard({
    id: tempId,
    columnId: targetColumnId,
    title,
    description: newCardSeed.description,
    metadata,
    raw: newRaw,
    isHeader: false,
  }));

  const newState = parsed.columns.map(c => ({
    id: c.id,
    cards: c.cards.map(card => ({ id: card.id })),
  }));
  const out = serializePlan(parsed, newState);

  // The text is read again BEFORE it is written. Afterwards would be too late: a file that
  // cannot be read would already be on disk.
  //
  // The card with the new id must be in its place. Anything else means that the text does not
  // say what it should, and nothing is written. That is the server's fault (500): no input
  // should get here, since `newCardRaw` encodes a text that starts like structure.
  let createdInOut: Card | null = null;
  let readBackError = 'the new card is not in its place in the text';
  try {
    const outCol = parsePlan(out).columns.find(c => c.id === targetColumnId);
    createdInOut = (outCol && outCol.cards[requested]) || null;
  } catch (e) {
    readBackError = e.message;
  }
  if (!createdInOut || createdInOut.id !== metadata[ID_KEY]) {
    return { ok: false, status: 500, error: `the card was not created, because the result could not be read back. Nothing was saved (${readBackError})` };
  }

  // The caller writes, archives and logs, so that a whole batch is one write.
  if (deferWrite) {
    return {
      ok: true, deferred: true, out, title, notices: text.notices,
      created: { id: createdInOut.id, column: targetColumnId, position: requested },
    };
  }
  replaceProjectFile(path, out, was ?? null);

  // Protected from the archiving below.
  const preSweepId = createdInOut.id;

  // `archived` goes into the answer, so that a card that left Done is not a surprise. The
  // writer is passed on, or the archiving would be logged as the person at the board.
  const { archived, notices } = autoArchiveOverflow(path, projectName, preSweepId, writerFromReq(req));

  const { newStat, reparsed } = finishWrite(path, projectName, req);
  const createdCard = reparsed.columns.flatMap(c => c.cards).find(c => c.id === preSweepId) || null;
  appendEvent({
    project: projectName,
    cardId: createdCard ? createdCard.id : null,
    title,
    action: 'create',
    writer: writerFromReq(req),
  });

  return {
    ok: true,
    newStat,
    reparsed,
    archived,
    created: createdCard
      ? { id: createdCard.id, column: targetColumnId, position: requested }
      : null,
    createdCard,
    columns: columnsToJson(reparsed.columns),
    notices: [...text.notices, ...(notices ?? [])],
  };
}

// ── Section heading ──
//
// Shared by `POST /api/headers` and the `header` op of a batch. The caller writes `out`.
// `body.position` counts from 0. Without it the heading goes last. A heading has no text
// and no fields but its Id line.
// `taken` is the cards that ended up under it, for `takenNotice` (patch-core.ts).
export type HeaderCreated = { ok: true; out: string; headerId: string; column: string; title: string; taken: Taken | null; };
export function createHeaderCore({ parsed, projectName, body, columnNotFoundMsg }: { parsed: Plan; projectName: string; body: Record<string, any>; columnNotFoundMsg: CreateDeps['columnNotFoundMsg']; }): CoreFail | HeaderCreated {
  const targetColumnId = typeof body.column === 'string' ? normalizeColumnId(body.column) : body.column;
  const title = typeof body.title === 'string' ? stripStatusEmojiFromTitle(body.title) : '';
  if (!targetColumnId) return { ok: false, status: 400, error: 'column is missing' };
  if (!title) return { ok: false, status: 400, ...message('title-empty') };
  // Plain text, like the title of a card.
  const titleTags = findTitleTags(title);
  if (titleTags.length) return { ok: false, status: 400, ...titleTagsMessage(titleTags) };
  const prefixError = headerTitlePrefixError(title);
  if (prefixError) return { ok: false, status: 400, ...prefixError };

  const targetCol = parsed.columns.find(c => c.id === targetColumnId);
  if (!targetCol) return { ok: false, status: 400, notFound: true, ...columnNotFoundMsg(projectName, targetColumnId, parsed) };
  if (!targetCol.writable) return { ok: false, status: 400, ...message('column-read-only', { column: targetColumnId }) };

  const positionError = positionTypeError(body.position);
  if (positionError) return { ok: false, status: 400, error: positionError };
  const requested = (typeof body.position === 'number' && body.position >= 0)
    ? Math.min(body.position, targetCol.cards.length)
    : targetCol.cards.length;

  const before = parsed.columns.map(c => ({ ...c, cards: [...c.cards] }));
  const headerId = mintCardId();
  // The blank line at the end separates it from the next card.
  const newRaw = `### ${title}\n- **${ID_KEY}:** ${headerId}\n`;
  const tempId = `__newhdr__${Date.now()}__${Math.random().toString(36).slice(2, 8)}`;
  targetCol.cards.splice(requested, 0, insertionCard({
    id: tempId,
    columnId: targetColumnId,
    title,
    description: '',
    metadata: { [ID_KEY]: headerId },
    raw: newRaw,
    isHeader: true,
  }));
  const newState = parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(card => ({ id: card.id })) }));
  const out = serializePlan(parsed, newState);
  return { ok: true, out, headerId, column: targetColumnId, title, taken: takenBy(before, parsePlan(out).columns, headerId) };
}
