// Changes a card. Used by PATCH /api/cards and by a batch (apply.ts), so that both do the
// same.
//
// NO I/O: it changes `parsed` and returns the new text (`out`). The caller writes, archives,
// logs and answers. `protectedId` is the id of the card in the new text, before anything is
// archived.

import { bodyRows, parsePlan, serializePlan, ensureMetadataInRaw, removeMetadataInRaw, duplicatedKeys, ID_KEY } from './parser.ts';
import { addItemRowsInRaw, setTitleInRaw, setTextInRaw, insertTextInRaw } from './card-raw.ts';
import { cardToHeading, commentChange, itemChange, itemFailure, newMarkdown, newText, writeComment, writeItem, writeMarkdown } from './card-changes.ts';
import { parseItemLine } from './checklist-line.ts';
import {
  defaultInsertPos, reorderWithinColumn, sectionInsertPos,
  VALID_TYPES, VALID_PRIORITIES, VALID_SIZES,
  isValidPlannedDate, stripStatusEmojiFromTitle,
} from './board-rules.ts';
import { LEGACY_VALUE_KEY, canonicalFieldValue } from './fields.ts';
import { asId, assigneeId, readAssignee, unknownAssignee } from './team.ts';
import type { Member } from './team.ts';
import { sanitizeHtml, findTitleTags, titleTagsMessage } from './html-sanitize.ts';
import { positionTypeError, stringTypeError, headerTitlePrefixError } from './write-fields.ts';
import { cardsTaken, computeSectionMove, defaultSectionSlot, sectionCardIds, snapToSectionSlot } from './section-move.ts';

import type { Card, Column, Plan } from './parser.ts';
import type { CoreFail, CreateDeps } from './create-card.ts';
import { message, orList, SIZES_TEXT } from './messages.ts';
import type { CommentStamp, NewText } from './card-changes.ts';

/** What it borrows from index.ts: the errors that list what is in the file. */
export interface PatchDeps {
  columnNotFoundMsg: CreateDeps['columnNotFoundMsg'];
  sectionNotFoundMsg: (sectionName: string, columnId: string, cards: { isHeader: boolean; title: string; }[]) => string;
}

const readOnly = (column: string): CoreFail => ({ ok: false, status: 400, ...message('column-read-only', { column }) });
/** A change that was made. `out` is the new text, not yet written. */
export interface PatchDone {
  ok: true;
  out: string;
  protectedId: string;
  // The cards that were moved: the card itself, or a heading and the cards that came along.
  // They are not archived by the move, and each one is logged.
  movedIds: string[];
  updatedColIdx: number;
  updatedCardIdx: number;
  fromColId: string | null;
  isMove: boolean;
  changedFields: string[];
  notices: string[];
  // For `takenNotice`, which the caller asks when it has the text as it was written.
  taken: Taken | null;
}

// The lines of the checklist, and the texts of the items as they are written.
const itemRows = (raw: string) => { const lines = raw.split('\n'); return bodyRows(lines).items.map(i => lines[i]); };
const itemTexts = (rows: string[]) => rows.map(row => sanitizeHtml(parseItemLine(row)?.text));

/**
 * `body` is the body of the request or a translated op, without types: every field is
 * checked here, except that the caller has already normalized `body.column`. `stamp` is
 * required from whoever lets the comment fields through. `team` is who can get the card (team.ts).
 */
export function patchCardCore({ parsed, team, cardId, foundCard, body, projectName, deps, stamp }: { parsed: Plan; team: Member[]; cardId: string; foundCard: Card; body: Record<string, any>; projectName: string; deps: PatchDeps; stamp?: CommentStamp; }): CoreFail | PatchDone {
  const { columnNotFoundMsg, sectionNotFoundMsg } = deps;

  // The place FIRST: a field of the wrong type would fall through every check below, and the
  // answer would say that it worked although nothing moved. Leaving a field out and `null`
  // both mean "do not touch it".
  for (const [field, label] of [['column', 'column'], ['section', 'section']]) {
    const v = body[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') {
      return { ok: false, status: 400, error: stringTypeError(label, v) };
    }
  }
  const positionError = positionTypeError(body.position);
  if (positionError) return { ok: false, status: 400, error: positionError };

  // A section heading can only change its title and its place. With fields or a text it would
  // be read as a card the next time. That is checked further down, when the result is known.

  // `section` puts the card last in a section, so that the caller does not have to count.
  // `section` and `position` answer the same question, so both at once is an error, and so is
  // an empty section.
  if (typeof body.section === 'string' && body.section.trim() === '') {
    return { ok: false, status: 400, error: 'section needs the title of a heading, not only spaces' };
  }
  const sectionName = (typeof body.section === 'string' && body.section !== '')
    ? body.section
    : null;
  if (sectionName !== null && typeof body.position === 'number' && body.position >= 0) {
    return { ok: false, status: 400, error: 'give either section or position, not both' };
  }
  if (sectionName !== null && foundCard.isHeader) {
    return { ok: false, status: 400, error: 'a section heading cannot be put under another one. Use position' };
  }

  // Every change below only writes its own lines in the raw text of the card. The card is
  // never rebuilt from the model, which does not have everything that is in the file.
  let newRaw = foundCard.raw;
  // The new title, and the new text when the WHOLE text is replaced (one line).
  let newTitle: string | undefined;
  let newDescription: string | undefined;
  // Text added to a card whose text is Markdown: paragraphs of their own.
  const inserts: { where: 'before' | 'after'; text: string; items: string[]; }[] = [];
  // Items from a new text, for the checklist.
  const newItems: { where: 'first' | 'last'; rows: string[]; }[] = [];
  const notices: string[] = [];
  let updatedMetadata = { ...foundCard.metadata };

  // When a field is on several lines the LAST one is read, but `ensureMetadataInRaw` writes the
  // FIRST, so the change would not be seen. It is refused, but only for a CHANGED value: a
  // client that sends the old value along must not fail. Clearing removes all the lines.
  const repeatedFields = new Map(duplicatedKeys(foundCard.raw.split('\n')).map(d => [d.key, d.count]));
  const repeatedFieldError = (key: string, changed: boolean): CoreFail | null => (changed && repeatedFields.has(key)
    ? {
      ok: false, status: 400,
      ...message('field-twice', { field: key, count: repeatedFields.get(key) ?? 0 }),
    }
    : null);

  if ('type' in body) {
    const t = body.type;
    if (t === null || t === '') {
      newRaw = removeMetadataInRaw(newRaw, 'Type');
      delete updatedMetadata['Type'];
    } else if (typeof t === 'string' && VALID_TYPES.includes(t.toLowerCase())) {
      const failure = repeatedFieldError('Type', t.toLowerCase() !== (foundCard.type || '').toLowerCase());
      if (failure) return failure;
      if (!repeatedFields.has('Type')) newRaw = ensureMetadataInRaw(newRaw, 'Type', t.toLowerCase());
      updatedMetadata['Type'] = t.toLowerCase();
    } else {
      return { ok: false, status: 400, error: `unknown type '${t}'. It should be ${orList(VALID_TYPES)}` };
    }
  }
  // Who IS TO do the card. An empty value clears it. An id or a name from the team is accepted,
  // and the id is stored. So is the value that the card already has, since the plan can have ids
  // from another computer. Such an id goes before somebody here with the same word as a name.
  if ('assigned' in body) {
    const a = body.assigned;
    const same = typeof a === 'string' && readAssignee(a) === foundCard.assigned;
    const canonical = typeof a !== 'string' ? null : same && asId(a) !== null ? foundCard.assigned : assigneeId(team, a);
    if (a === null || a === '') {
      newRaw = removeMetadataInRaw(newRaw, 'Assigned');
      delete updatedMetadata['Assigned'];
    } else if (canonical !== null) {
      const failure = repeatedFieldError('Assigned', canonical !== foundCard.assigned);
      if (failure) return failure;
      if (!repeatedFields.has('Assigned')) newRaw = ensureMetadataInRaw(newRaw, 'Assigned', canonical);
      updatedMetadata['Assigned'] = canonical;
    } else if (!same) {
      return { ok: false, status: 400, error: unknownAssignee(team, a) };
    }
  }
  // 'priority' is an older name of `value`. The old field `Prioritet:` is removed at the same
  // time, so a file changes over as its cards are edited.
  if ('priority' in body || 'value' in body) {
    const p = body.value !== undefined ? body.value : body.priority;
    const canonical = typeof p === 'string' ? canonicalFieldValue('Value', p) : null;
    if (p === null || p === '') {
      newRaw = removeMetadataInRaw(newRaw, 'Value');
      newRaw = removeMetadataInRaw(newRaw, LEGACY_VALUE_KEY);
      delete updatedMetadata['Value'];
      delete updatedMetadata[LEGACY_VALUE_KEY];
    } else if (canonical !== null) {
      const failure = repeatedFieldError('Value', canonical !== foundCard.priority);
      if (failure) return failure;
      if (!repeatedFields.has('Value')) newRaw = ensureMetadataInRaw(newRaw, 'Value', canonical);
      newRaw = removeMetadataInRaw(newRaw, LEGACY_VALUE_KEY);
      updatedMetadata['Value'] = canonical;
      delete updatedMetadata[LEGACY_VALUE_KEY];
    } else {
      return { ok: false, status: 400, error: `unknown value '${p}'. It should be ${orList(VALID_PRIORITIES)}` };
    }
  }
  if ('size' in body) {
    const s = body.size;
    if (s === null || s === '') {
      newRaw = removeMetadataInRaw(newRaw, 'Size');
      delete updatedMetadata['Size'];
    } else if (typeof s === 'string' && VALID_SIZES.includes(s.toLowerCase())) {
      const norm = s.toUpperCase();
      const failure = repeatedFieldError('Size', norm !== (foundCard.size || '').toUpperCase());
      if (failure) return failure;
      if (!repeatedFields.has('Size')) newRaw = ensureMetadataInRaw(newRaw, 'Size', norm);
      updatedMetadata['Size'] = norm;
    } else {
      return { ok: false, status: 400, error: `unknown size '${s}'. It should be ${SIZES_TEXT}` };
    }
  }
  // When the card is planned to start. Independent of Started, when it really did.
  if ('planned' in body) {
    const d = body.planned;
    if (d === null || d === '') {
      newRaw = removeMetadataInRaw(newRaw, 'Planned');
      delete updatedMetadata['Planned'];
    } else if (isValidPlannedDate(d)) {
      const norm = d.trim();
      const failure = repeatedFieldError('Planned', norm !== foundCard.planned);
      if (failure) return failure;
      if (!repeatedFields.has('Planned')) newRaw = ensureMetadataInRaw(newRaw, 'Planned', norm);
      updatedMetadata['Planned'] = norm;
    } else {
      return { ok: false, status: 400, error: `the planned date '${d}' is not a date. Write it as YYYY-MM-DD` };
    }
  }
  if ('title' in body) {
    // Check for an empty title AFTER this: it can have been only emoji.
    const cleanTitle = typeof body.title === 'string' ? stripStatusEmojiFromTitle(body.title) : '';
    if (!cleanTitle) {
      return { ok: false, status: 400, ...message('title-empty') };
    }
    // A title is plain text. This is also where a heading is renamed.
    const titleTags = findTitleTags(cleanTitle);
    if (titleTags.length) return { ok: false, status: 400, ...titleTagsMessage(titleTags) };
    if (foundCard.isHeader) {
      const prefixError = headerTitlePrefixError(cleanTitle);
      if (prefixError) return { ok: false, status: 400, ...prefixError };
    }
    // The same title is no change: the line stays byte for byte, also with space that the title
    // in the model does not have.
    if (cleanTitle !== foundCard.title) newTitle = cleanTitle;
  }
  // appendBody and prependBody add to the EXISTING text on the server, so that nobody has to
  // read the text and send all of it back, which silently replaces it when the reading was old.
  //
  // `null` means "do not touch it" here, unlike for `description`, where it clears: there is no
  // such thing as adding nothing. An empty text is an error, or the answer would say that it
  // worked although nothing was added.
  const appendVal = typeof body.appendBody === 'string' ? body.appendBody : undefined;
  const prependVal = typeof body.prependBody === 'string' ? body.prependBody : undefined;
  for (const [v, label] of [[body.appendBody, 'appendBody'], [body.prependBody, 'prependBody']]) {
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') {
      return { ok: false, status: 400, error: stringTypeError(label, v) };
    }
    if (v.trim() === '') {
      return { ok: false, status: 400, error: `${label} needs text to add, not only spaces` };
    }
  }
  // Not together with `description`, since one of them would silently be ignored. The VALUE
  // decides and not whether the key is there: a program that sends every field, with `null` for
  // "do not touch", must not fail.
  if ((appendVal !== undefined || prependVal !== undefined) && 'description' in body) {
    return { ok: false, status: 400, error: 'give either a new text or text to add, not both' };
  }
  const whole = newMarkdown(body, foundCard);
  if (whole && !whole.ok) return whole;
  // When the text of a card is Markdown, `description` never replaces it: whoever sends that
  // field has only seen the preview, and would write one line over lists, code blocks and
  // paragraphs. Clearing is refused too. The whole text is sent as `markdown`.
  if (foundCard.markdown !== null && 'description' in body) {
    return {
      ok: false, status: 400,
      ...message('markdown-kept'),
    };
  }
  if (appendVal !== undefined || prependVal !== undefined) {
    // Only the NEW text is checked and sanitized. The text in the file is left alone.
    const clean: Record<'before' | 'after', NewText | undefined> = { before: undefined, after: undefined };
    for (const [v, where, label] of [[prependVal, 'before', 'prependBody'], [appendVal, 'after', 'appendBody']] as const) {
      if (v === undefined) continue;
      const added = newText(v);
      if (!added.ok) return added;
      // Only tags without text (`<br>`): nothing is left to add.
      if (added.text === '' && !added.items.length) {
        return { ok: false, status: 400, error: `${label}: nothing is left of the text after sanitizing, so there is nothing to add. Nothing was saved` };
      }
      clean[where] = added;
      notices.push(...added.notices);
      // Only items: they belong to the list, not to the text.
      if (added.items.length && (added.text === '' || foundCard.markdown === null)) newItems.push({ where: where === 'before' ? 'first' : 'last', rows: added.items });
    }
    const [before, after] = [clean.before?.text, clean.after?.text];
    if (foundCard.markdown !== null) {
      // Paragraphs of their own: the existing lines stay as they are.
      for (const [where, added] of [['before', clean.before], ['after', clean.after]] as const) if (added?.text) inserts.push({ where, text: added.text, items: added.items });
    } else if (before || after) {
      // The text is one line, and what is added goes on the SAME line, after `<br><br>`.
      let combined = foundCard.description || '';
      if (before) combined = combined ? `${before}<br><br>${combined}` : before;
      if (after) combined = combined ? `${combined}<br><br>${after}` : after;
      newDescription = sanitizeHtml(combined);
    }
  } else if ('description' in body) {
    // HTML that is not allowed is refused, never silently removed. This is the only way into
    // the file, so what is stored is always safe to render as HTML.
    newDescription = '';
    if (typeof body.description === 'string') {
      const text = newText(body.description);
      if (!text.ok) return text;
      // The items on the card stay when the text is replaced. If the caller sends them along
      // they would be there twice.
      const existing = new Set(itemTexts(itemRows(foundCard.raw)));
      const twice = itemTexts(text.items).find(item => existing.has(item));
      if (twice !== undefined) return { ok: false, status: 400, ...message('item-exists', { item: twice }) };
      newDescription = text.text;
      if (text.items.length) newItems.push({ where: 'last', rows: text.items });
      notices.push(...text.notices);
    } else if (body.description !== null) {
      // Neither a string nor null is an error. Falling through would silently CLEAR the text of
      // the card. `null` does clear it.
      return { ok: false, status: 400, error: stringTypeError('description', body.description) };
    }
  }
  // Does the change give the card a text? This is enough for a heading too: it never has
  // `markdown`, so everything that is added to it goes through `newDescription`.
  const addsText = (newDescription !== undefined && newDescription.trim() !== '') || newItems.length > 0 || Boolean(whole?.markdown.trim());

  // A heading that would GET a field or a text is refused, since it would become a card. This
  // looks at the result, so clearing a field that is not there is fine.
  if (foundCard.isHeader) {
    // The Id line is the identity of the heading and does not count.
    const newFields = Object.keys(updatedMetadata).filter(k => k !== ID_KEY);
    if (newFields.length > 0 || addsText) {
      const reasons = [...newFields, ...(addsText ? ['a text'] : [])];
      return {
        ok: false, status: 400,
        error: `a section heading cannot have ${reasons.join(', ')}, because it would become a card. You can change its title or move it. Nothing was saved`,
      };
    }
  }

  // The item first: when several items have the same text, the key is made from the whole
  // body as it was when the caller read it.
  const item = itemChange(body);
  if (item && !item.ok) return item;
  if (item) {
    if (foundCard.isHeader) {
      return { ok: false, status: 400, error: 'a section heading cannot have a checklist. Nothing was saved' };
    }
    const r = writeItem(newRaw, item);
    if (!r.ok) return r;
    newRaw = r.raw;
  }

  // Every writer only touches its own lines, so the order among them does not matter.
  if (newTitle !== undefined) newRaw = setTitleInRaw(newRaw, newTitle);
  if (newDescription !== undefined) {
    const before = itemRows(newRaw).join('\n');
    newRaw = setTextInRaw(newRaw, newDescription);
    // If the new text opens a code block and does not close it (`~~~`), the items below would
    // become text in it.
    if (itemRows(newRaw).join('\n') !== before) return itemFailure('not-readable');
  }
  if (whole) {
    const r = writeMarkdown(newRaw, whole.markdown, foundCard.markdown !== null);
    if (!r.ok) return r;
    newRaw = r.raw;
    notices.push(...r.notices);
  }
  for (const { where, text, items } of inserts) {
    const inserted = insertTextInRaw(newRaw, text, where, items);
    if (inserted === null) {
      return {
        ok: false, status: 400,
        error: 'the text of this card ends inside an HTML comment that is never closed, so text added after it would not be visible – nothing was saved. '
          + 'Close the comment in PLAN.md first, or add the text before with --prepend-body (prependBody).',
      };
    }
    if (!inserted.ok) return itemFailure(inserted.reason);
    newRaw = inserted.raw;
  }
  for (const { where, rows } of newItems) {
    const r = addItemRowsInRaw(newRaw, rows, where);
    if (!r.ok) return itemFailure(r.reason);
    newRaw = r.raw;
  }

  // The comment last, in the raw text as it is after the changes above.
  const change = commentChange(body);
  if (change && 'ok' in change) return change;
  if (change) {
    if (!stamp) throw new Error('patchCardCore: a comment needs a stamp');
    if (foundCard.isHeader) {
      return { ok: false, status: 400, error: 'a section heading cannot have comments – nothing was saved.' };
    }
    const r = writeComment(newRaw, change, stamp);
    if (!r.ok) return r;
    newRaw = r.raw;
  }

  // The place of the card is kept, so that it can be found in the new text whatever its id is.
  let updatedColIdx = -1;
  let updatedCardIdx = -1;
  let sourceColIdx = -1;
  for (let ci = 0; ci < parsed.columns.length; ci++) {
    const col = parsed.columns[ci];
    const idx = col.cards.findIndex(x => x.id === cardId);
    if (idx >= 0) {
      col.cards[idx] = { ...col.cards[idx], raw: newRaw };
      sourceColIdx = ci;
      updatedColIdx = ci;
      updatedCardIdx = idx;
      break;
    }
  }

  // The layout to write. serializePlan sets Started and Completed when the column changes.
  let stateColumns;
  const changesColumn = 'column' in body && typeof body.column === 'string' && body.column !== ''
      && sourceColIdx >= 0 && parsed.columns[sourceColIdx].id !== body.column;
  const hasExplicitPlace = typeof body.position === 'number' && body.position >= 0;

  // A heading moves ALONE unless `withCards` is set: moving an id means moving that one thing.
  // The answer then says how many cards were left behind.
  const withCards = body.withCards === true;
  const movesSection = foundCard.isHeader && sourceColIdx >= 0 && withCards && (changesColumn || hasExplicitPlace);

  if (movesSection) {
    // ── Heading and `withCards`: the WHOLE section moves ──
    //
    // The heading and the cards under it, up to the next heading or the end of the column. The
    // same for another column and for a new place in the same one, so that the command does not
    // mean two things.
    const targetColumnId = changesColumn ? body.column : parsed.columns[sourceColIdx].id;
    const targetColumn = parsed.columns.find(c => c.id === targetColumnId);
    if (!targetColumn) {
      return { ok: false, status: 400, notFound: true, ...columnNotFoundMsg(projectName, targetColumnId, parsed) };
    }
    if (!targetColumn.writable) {
      return readOnly(targetColumnId);
    }
    // Within the same column the place is counted in the list WITHOUT the section, since it is
    // removed before it is inserted.
    const section = sectionCardIds(parsed.columns, cardId);
    const remaining = changesColumn
      ? targetColumn.cards
      : targetColumn.cards.filter(c => !section.has(c.id));
    const rawIdx = hasExplicitPlace
      ? Math.min(body.position, remaining.length)
      : defaultInsertPos(targetColumnId, remaining);
    // Both land on a slot from `sectionSlots`, the same places that the board offers.
    //
    // An explicit place is snapped DOWN: in the middle of another section it would split that
    // one, and its cards would silently end up in the moved section.
    //
    // The default place comes from the rules of the column, but never takes over loose cards.
    const idx = hasExplicitPlace
      ? snapToSectionSlot(remaining, rawIdx)
      : defaultSectionSlot(remaining, rawIdx);
    const insertBeforeId = idx <= 0
      ? '__first__'
      : (idx >= remaining.length ? null : remaining[idx].id);

    const moved = computeSectionMove(parsed.columns, cardId, { columnId: targetColumnId, insertBeforeId });
    if (!moved) {
      // Only if the card disappeared since it was looked up.
      return { ok: false, status: 404, notFound: true, ...message('card-unknown', { id: cardId }) };
    }
    stateColumns = moved.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
    updatedColIdx = parsed.columns.findIndex(c => c.id === targetColumnId);
    updatedCardIdx = stateColumns[updatedColIdx].cards.findIndex(x => x.id === cardId);
  } else if (changesColumn) {
    const targetCol = parsed.columns.find(c => c.id === body.column);
    if (!targetCol) {
      return { ok: false, status: 400, notFound: true, ...columnNotFoundMsg(projectName, body.column, parsed) };
    }
    if (!targetCol.writable) {
      return readOnly(body.column);
    }
    // The place in another column: `section`, `position` or the rules of the column
    // (board-rules.ts).
    let targetInsertIdx;
    if (sectionName !== null) {
      const pos = sectionInsertPos(targetCol.cards, sectionName);
      if (pos === null) return { ok: false, status: 400, notFound: true, error: sectionNotFoundMsg(sectionName, body.column, targetCol.cards) };
      targetInsertIdx = pos;
    } else if (typeof body.position === 'number' && body.position >= 0) {
      targetInsertIdx = Math.min(body.position, targetCol.cards.length);
    } else {
      targetInsertIdx = defaultInsertPos(body.column, targetCol.cards);
      // A heading takes no cards unless a place was asked for.
      if (foundCard.isHeader) targetInsertIdx = defaultSectionSlot(targetCol.cards, targetInsertIdx);
    }
    stateColumns = parsed.columns.map((c, ci) => {
      if (ci === sourceColIdx) {
        return { id: c.id, cards: c.cards.filter(x => x.id !== cardId).map(x => ({ id: x.id })) };
      }
      if (c.id === body.column) {
        const ids = c.cards.map(x => ({ id: x.id }));
        ids.splice(targetInsertIdx, 0, { id: cardId });
        return { id: c.id, cards: ids };
      }
      return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
    });
    updatedColIdx = parsed.columns.findIndex(c => c.id === body.column);
    updatedCardIdx = targetInsertIdx;
  } else if (((typeof body.position === 'number' && body.position >= 0) || sectionName !== null) && sourceColIdx >= 0
      && (!('column' in body) || body.column === '' || body.column === parsed.columns[sourceColIdx].id)) {
    // A new place in the same column. Started and Completed do not change.
    const srcCol = parsed.columns[sourceColIdx];
    let targetPos = body.position;
    if (sectionName !== null) {
      // Counted in the list WITHOUT the card, which is removed before it is inserted. Otherwise
      // a card from above the section would land below the next heading.
      const without = srcCol.cards.filter(x => x.id !== cardId);
      targetPos = sectionInsertPos(without, sectionName);
      if (targetPos === null) return { ok: false, status: 400, notFound: true, error: sectionNotFoundMsg(sectionName, srcCol.id, without) };
    }
    const newOrder = reorderWithinColumn(srcCol.cards.map(x => x.id), cardId, targetPos);
    stateColumns = parsed.columns.map((c, ci) => {
      if (ci === sourceColIdx) return { id: c.id, cards: newOrder.map(id => ({ id })) };
      return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
    });
    updatedColIdx = sourceColIdx;
    updatedCardIdx = newOrder.indexOf(cardId);
  } else {
    stateColumns = parsed.columns.map(c => ({
      id: c.id,
      cards: c.cards.map(card => ({ id: card.id }))
    }));
  }
  const out = serializePlan(parsed, stateColumns);

  // Found by its place, since the id may have changed.
  let protectedId = cardId;
  if (updatedColIdx >= 0 && updatedCardIdx >= 0) {
    const preSweep = parsePlan(out);
    const preCol = preSweep.columns[updatedColIdx];
    const written = preCol?.cards[updatedCardIdx];
    const becameHeading = cardToHeading(parsed.columns, stateColumns, preSweep);
    if (becameHeading) return becameHeading;
    if (written) protectedId = written.id;
  }

  // The id of a card NEVER changes. It can only happen to a card written by hand, without an Id
  // line, whose id is derived from its title. That is refused, and not patched with a list of
  // old ids, which could lead a write to the wrong card. `wahss repair --write` gives the card
  // an id.
  if (protectedId !== cardId) {
    return {
      ok: false, status: 400,
      ...message('id-would-change', { title: foundCard.title }),
    };
  }

  const fromColId = sourceColIdx >= 0 ? parsed.columns[sourceColIdx].id : null;
  const isMove = 'column' in body && typeof body.column === 'string' && body.column !== ''
    && fromColId !== null && fromColId !== body.column;
  const changedFields = [];
  if ('title' in body) changedFields.push('title');
  // Text that was added is also a change of the text.
  if ('description' in body || whole || appendVal !== undefined || prependVal !== undefined) changedFields.push('body');
  if ('priority' in body || 'value' in body) changedFields.push('value');
  if ('size' in body) changedFields.push('size');
  if ('type' in body) changedFields.push('type');
  if ('assigned' in body) changedFields.push('assigned');
  if ('planned' in body) changedFields.push('planned');
  if (item) changedFields.push('checklist');
  if (change) changedFields.push(change.kind === 'add' ? 'comment' : `comment-${change.kind}`);

  const headerMoved = foundCard.isHeader && (changesColumn || hasExplicitPlace);
  const columnsAfter = headerMoved ? parsePlan(out).columns : [];
  const taken = headerMoved ? takenBy(parsed.columns, columnsAfter, cardId) : null;
  // The only rule for every way to move a heading, with its cards or alone: a heading that
  // has cards never takes over others, also when its own would stay behind. That is most often a
  // forgotten `withCards`. The move is refused, and not made to another place than the one asked
  // for. A heading without cards may take them: that is how loose cards get a heading, and
  // `takenNotice` says so.
  const own = sectionCardIds(parsed.columns, cardId);
  if (taken && own.size > 1) {
    const { id: column, cards } = parsed.columns[updatedColIdx];
    // Would the same move with the cards change anything? It may end up where the section is now.
    const rest = cards.filter(c => !own.has(c.id));
    const stays = snapToSectionSlot(rest, body.position) === cards.findIndex(c => c.id === cardId);
    return { ok: false, status: 400, error: wouldTakeMessage(foundCard.title, column, taken, movesSection, stays) };
  }
  const movedIds = movesSection ? [...own] : [cardId];

  return {
    ok: true, out, protectedId, movedIds, updatedColIdx, updatedCardIdx,
    fromColId, isMove, changedFields, taken,
    notices: [
      ...notices,
      ...(whole ? bodyShrinkNotice(foundCard.markdown ?? foundCard.description, whole.markdown, foundCard.title) : bodyShrinkNotice(foundCard.description, newDescription, foundCard.title)),
      ...(headerMoved ? headerOrphanNotice(parsed.columns, columnsAfter, cardId) : []),
    ],
  };
}

// ── Notice: a heading moved alone and left cards behind ──
//
// The cards then belong to the heading above, or to none. That is what the command means, but
// it must not be SILENT.
//
// It is worked out from the text AFTER the move. From the state before it would name cards
// that did not change place. Before and after are compared with the same definition of a
// section (`sectionCardIds`).
export function headerOrphanNotice(columnsBefore: Column[], columnsAfter: Column[], headerId: string): string[] {
  const before = sectionCardIds(columnsBefore, headerId);
  const after = sectionCardIds(columnsAfter, headerId);
  // Under the heading before, but not after.
  const left = [...before].filter(id => !after.has(id));
  if (left.length === 0) return [];

  // Where are they NOW? They are next to each other, so the first one is enough.
  const col = columnsAfter.find(c => c.cards.some(x => x.id === left[0]));
  // Cannot happen, since the move does not remove the card. For the type check.
  if (!col) return [];
  const idx = col.cards.findIndex(x => x.id === left[0]);
  let headingAbove = null;
  for (let i = idx - 1; i >= 0; i--) {
    if (col.cards[i].isHeader) { headingAbove = col.cards[i].title; break; }
  }
  const where = headingAbove === null
    ? `at the top of ${col.id}, without a heading`
    : `under "${headingAbove}"`;
  return [
    `${left.length === 1 ? '1 card was' : `${left.length} cards were`} under the heading and did NOT move with it. Now ${where}. `
    + 'To take the cards along, use --with-cards (withCards).',
  ];
}

// ── A heading that takes over cards ──
//
// A card belongs to the heading above it, so a heading in a new place takes the cards below it.
// The move is refused when the heading has cards already (patchCardCore). Otherwise the answer says
// which cards were taken.
//
// A command in these texts works when it is copied. The server tests run it.

// Where the cards were, after "that".
function wasWhere(cards: Taken['cards']): string {
  const were = cards.length === 1 ? 'was' : 'were';
  if (cards.some(c => c.from !== cards[0].from)) return `${were} somewhere else`;
  return cards[0].from === null ? 'had no heading' : `${were} under "${cards[0].from}"`;
}

function wouldTakeMessage(title: string, column: string, taken: Taken, withCards: boolean, stays: boolean): string {
  const count = taken.cards.length;
  const addHeading = `wahss header add "TITLE" --column ${column} --position first`;
  if (!withCards) {
    // With the flag the section snaps to the start of the section above, or to the top, where
    // the loose cards need a heading first.
    const loose = taken.cards[0].from === null;
    return `"${title}" has cards of its own, and would take over ${count === 1 ? '1 card' : `${count} cards`} that ${wasWhere(taken.cards)}. Nothing was saved. `
      + (stays ? '' : `To move the whole section, ${loose ? `give those without a heading one first: ${addHeading}, and then ` : ''}make the same move with --with-cards (withCards). `)
      + `To put another card under "${title}", move that card, not the heading`;
  }
  const [cards, them] = count === 1 ? [`the card at the top of ${column} has`, 'it'] : [`the ${count} cards at the top of ${column} have`, 'them'];
  const below = count + 1;
  return `${cards} no heading and would end up under "${title}". Nothing was saved. `
    + `Give ${them} a heading first: ${addHeading}, and then move "${title}" again, still with --with-cards (withCards). `
    + `Or put "${title}" below ${them} with --position ${below} (index ${below})`;
}

/** Cards that a heading took over, and the heading that each one was under before. */
export interface Taken { headerId: string; cards: { id: string; from: string | null; }[]; }

export function takenBy(before: Column[], after: Column[], headerId: string): Taken | null {
  const ids = cardsTaken(before, after, headerId);
  if (ids.length === 0) return null;
  const cards = ids.map(id => {
    const col = before.find(c => c.cards.some(k => k.id === id))?.cards ?? [];
    return { id, from: col.slice(0, col.findIndex(k => k.id === id)).findLast(k => k.isHeader)?.title ?? null };
  });
  return { headerId, cards };
}

// `columns` is the plan as it was written. In a batch a later operation can have moved the heading
// or the cards, and the place in the text must be right when somebody uses it. A card that Done
// archived in the same write is not there either.
//
// The command is only given when it moves exactly the cards that were taken, that is when they are
// last under the heading. A later operation can have put another card below them.
export function takenNotice(columns: Column[], taken: Taken | null): string[] {
  const col = columns.find(c => c.cards.some(k => k.id === taken?.headerId));
  if (!col || !taken) return [];
  const under = [...sectionCardIds(columns, taken.headerId)];
  const cards = taken.cards.filter(c => under.includes(c.id));
  if (cards.length === 0) return [];
  const ids = new Set(cards.map(c => c.id));
  const title = col.cards.find(k => k.id === taken.headerId)!.title;
  const one = cards.length === 1;
  const what = `${one ? '1 card' : `${cards.length} cards`} that ${wasWhere(cards)} ${one ? 'is' : 'are'} now under "${title}"`;
  const last = under.slice(-cards.length);
  if (!last.every(id => ids.has(id))) return [what];
  const at = col.cards.findIndex(k => k.id === last[0]);
  return [
    `${what}. If that was not the intention, give ${one ? 'it a heading of its own' : 'them a heading of their own'}: `
    + `wahss header add "TITLE" --column ${col.id} --position ${at + 1}`,
  ];
}

// ── Notice: the text of a card disappeared or became much shorter ──
//
// An empty text CLEARS the field, so a script whose previous step failed can silently empty a
// card. Git has the text, but somebody must know that they should look. A notice and not an
// error: it must never stop somebody who means it. It is in the answer, so that it reaches
// whoever wrote.

// Shorter texts are cheap to write again, and a notice there would only be noise.
export const BODY_SHRINK_MIN_CHARS = 200;
// How much of the text must be LEFT to pass without a notice.
export const BODY_SHRINK_KEEP_RATIO = 0.5;

export function bodyShrinkNotice(before: unknown, after: unknown, title: string): string[] {
  // Only when the text was written. A move never gets here.
  if (typeof after !== 'string' || typeof before !== 'string') return [];
  const lengthBefore = before.length;
  const lengthAfter = after.length;
  if (lengthBefore < BODY_SHRINK_MIN_CHARS) return [];
  if (lengthAfter >= lengthBefore * BODY_SHRINK_KEEP_RATIO) return [];
  const removed = lengthBefore - lengthAfter;
  const left = lengthAfter === 0
    ? 'the text is now EMPTY'
    : `${lengthAfter} characters left`;
  return [
    `the text of "${title}" is ${removed} characters shorter (${lengthBefore} → ${lengthAfter}, ${left}). `
    + 'Was that intended? The earlier text is in git, if PLAN.md was committed after it was written.',
  ];
}
