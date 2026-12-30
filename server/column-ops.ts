// Adding, renaming and deleting a column. Pure functions: index.ts reads the file, checks
// mtime and writes `out`.
//
// A column IS its heading line, so a line is added, replaced or removed. The text is the
// serialized one (`withPlan` in index.ts), and the lines are found with the parser's own
// question (`isColumnHeadingLine`), so that they match the list of columns.
//
// A column operation never changes a card. Every card stays in its column, in the same
// order and with the same text. That is CHECKED before the write: the result is read
// with the parser and compared with the state before (`checkResult`). If it does not
// match, nothing is written.
//
// Two more checks:
//
//   - Delete: only a column without cards and without any text but blank lines, `---` and
//     HTML comments. A `##` heading with prose below it looks empty on the board, and the
//     prose would disappear with it.
//   - Name: one line, without `#` first and without HTML, and it may not give an id that
//     exists, since the parser would refuse the file. A name whose id is taken (`Done.`,
//     `Archive`) is fine: it gets the id with a suffix (columns.ts).

import {
  COLUMN_DEFAULT_ORDER, TOGGLABLE_COLUMNS, columnDef, columnHeadingLine, customColumnHeadingLine,
  normalizeColumnId, resolveColumn,
} from './columns.ts';
import { findTitleTags } from './html-sanitize.ts';
import { isColumnHeadingLine, parsePlan, rowKinds, storedCardId } from './parser.ts';

import type { Card, Plan } from './parser.ts';
import { message } from './messages.ts';
import type { Message } from './messages.ts';

export type ColumnOpFail = { ok: false; status: number; error: string; };
export type ColumnOpDone = { ok: true; out: string; column: { id: string; name: string; custom: boolean; }; };
export type ColumnRenamed = ColumnOpDone & { previousId: string; };
export type ColumnDeleted = { ok: true; out: string; columnId: string; };

const fail = (status: number, reason: string | Message): ColumnOpFail => ({ ok: false, status, ...(typeof reason === 'string' ? { error: reason } : reason) });

// ── The name ──
//
// The error, or null when the name can be a heading line. Checks the FORM. Whether the id
// is free is checked by the operation, which knows the columns of the file.
export function columnNameError(name: unknown): string | null {
  if (typeof name !== 'string') return `the column name must be a string (got ${JSON.stringify(name)})`;
  const trimmed = name.trim();
  if (!trimmed) return 'the column name cannot be empty';
  // U+2028/U+2029 end a line for many readers but not for the parser, and a control
  // character cannot be seen by whoever has to correct the heading.
  if (/[\r\n\u2028\u2029]/.test(trimmed)) return 'the column name must be a single line';
  if ([...trimmed].some(ch => { const c = ch.codePointAt(0) as number; return c < 0x20 || c === 0x7f; })) return 'the column name cannot contain control characters';
  if (trimmed.startsWith('#')) return "give the name without '#' – the server writes '## ' itself";
  const tags = findTitleTags(trimmed);
  if (tags.length) return `HTML does not work in a column name: ${tags.map(t => `<${t}>`).join(', ')}`;
  // Not a tag, but it opens or closes an HTML comment for every reader of Markdown.
  if (trimmed.includes('<!--') || trimmed.includes('-->')) return 'the column name cannot contain an HTML comment marker (<!-- or -->)';
  return null;
}

// ── Line numbers ──
//
// The index of each column's heading line. null when they are not as many as the columns:
// every cut would then be at the wrong line.
function headingLineIndexes(lines: string[], parsed: Plan): number[] | null {
  const idxs: number[] = [];
  for (let i = 0; i < lines.length; i++) if (isColumnHeadingLine(lines[i])) idxs.push(i);
  return idxs.length === parsed.columns.length ? idxs : null;
}
const MISALIGNED = 'the column headings in the file could not be matched to the columns – nothing was saved';

// ── The check before the write ──
//
// `expectedIds` are the ids of the columns after the operation, in order. `moved` is a
// column that changed id when it was renamed: its cards must be under the new id.
//
// A card without an id and without `Added` has an id made from its column and its place
// (baseStableId in parser.ts), which changes with the column. In the renamed column such
// a card is compared by place, title and text. All others are compared by id too.
//
// The text is compared without the space at the end: adding and deleting leaves exactly
// one blank line between the blocks, and those lines belong to the joint, not the card.
const DERIVED_ID = '(derived from the column)';
function idFollowsColumn(card: Card): boolean {
  return storedCardId(card) === null && !card.isHeader && !card.added;
}
function checkResult(before: Plan, out: string, expectedIds: string[], moved?: { from: string; to: string; }): string | null {
  let after: Plan;
  try {
    after = parsePlan(out);
  } catch (e) {
    return `the result could not be read back: ${(e as Error).message}`;
  }
  const ids = after.columns.map(c => c.id);
  if (JSON.stringify(ids) !== JSON.stringify(expectedIds)) {
    return `the columns would be ${ids.join(', ')} – expected ${expectedIds.join(', ')}`;
  }
  const cardsOf = (plan: Plan, renamedId?: string) => new Map(plan.columns.map(c => [c.id, c.cards.map(k =>
    `${c.id === renamedId && idFollowsColumn(k) ? DERIVED_ID : k.id}\u0000${k.title}\u0000${k.raw.trimEnd()}`)]));
  const was = cardsOf(before, moved?.from);
  const is = cardsOf(after, moved?.to);
  for (const col of before.columns) {
    const nowId = moved && moved.from === col.id ? moved.to : col.id;
    const now = is.get(nowId);
    // A deleted column is missing in the result. If it had cards, they count as lost here.
    if (JSON.stringify(now ?? []) !== JSON.stringify(was.get(col.id))) {
      return `the cards in ${col.id} would change`;
    }
  }
  // The text around the cards, under a heading before the first card and after the last,
  // belongs to the column and must stay.
  const textOf = (plan: Plan) => new Map(plan.columns.map(c => [c.id, `${(c.preamble ?? '').trim()}\u0000${(c.tail ?? '').trim()}`]));
  const textWas = textOf(before);
  const textIs = textOf(after);
  for (const col of before.columns) {
    const nowId = moved && moved.from === col.id ? moved.to : col.id;
    if (textIs.has(nowId) && textIs.get(nowId) !== textWas.get(col.id)) return `the text under the heading of ${col.id} would change`;
  }
  const total = (plan: Plan) => plan.columns.reduce((n, c) => n + c.cards.length, 0);
  if (total(after) !== total(before)) return `the number of cards would change (${total(before)} → ${total(after)})`;
  if ((after.header ?? '').trimEnd() !== (before.header ?? '').trimEnd()) return 'the text before the first column would change';
  return null;
}
const checkFailed = (why: string) => fail(500, `the column change was not saved: ${why}. Nothing was saved.`);

// Inserts a block before line `at`, with exactly one blank line on each side, or none
// before it at the top of the file.
function insertBlock(lines: string[], at: number, block: string): string {
  const before = lines.slice(0, at).join('\n').replace(/(?<!\n)\n+$/, '');
  const after = lines.slice(at).join('\n').replace(/^\n+/, '');
  const out = before ? `${before}\n\n${block}\n\n${after}` : `${block}\n\n${after}`;
  return out.endsWith('\n') ? out : `${out}\n`;
}

// ── Add ──
//
//   - `columnId`: one of the optional built-in ones.
//   - `name`: any column. The name of a built-in one that the file does not have gives
//     that one, any other name gives an own column.
//
// The place is before `before` if it is given. Otherwise a built-in column goes to its
// place in the default order, and an own column just before Done.
//
// Done is where a card ends, so an own column is never added after it. One that already
// stands there in the file is left where it is.
export function addColumn(parsed: Plan, text: string, body: { columnId?: unknown; name?: unknown; before?: unknown; }): ColumnOpFail | ColumnOpDone {
  const hasId = body.columnId !== undefined && body.columnId !== null;
  const hasName = body.name !== undefined && body.name !== null;
  if (hasId && hasName) return fail(400, 'give either columnId or name, not both');

  let target: { id: string; name: string; custom: boolean; };
  let headingLine: string;
  if (hasName) {
    const nameError = columnNameError(body.name);
    if (nameError) return fail(400, nameError);
    const col = resolveColumn(body.name as string);
    target = { id: col.id, name: col.name, custom: col.custom };
    headingLine = col.custom ? customColumnHeadingLine(body.name as string) : columnHeadingLine(col.id);
  } else {
    const columnId = normalizeColumnId(body.columnId);
    if (typeof columnId !== 'string' || !TOGGLABLE_COLUMNS.has(columnId)) {
      return fail(400, message('column-protected', { column: String(columnId) }));
    }
    const def = columnDef(columnId);
    if (!def) return fail(400, message('column-protected', { column: String(columnId) }));
    target = { id: def.id, name: def.name, custom: false };
    headingLine = columnHeadingLine(columnId);
  }

  if (parsed.columns.some(c => c.id === target.id)) {
    return fail(409, hasName
      ? `a column with the id '${target.id}' already exists (${JSON.stringify(parsed.columns.find(c => c.id === target.id)?.headingLine)})`
      : message('column-exists', { column: target.id }));
  }

  const lines = text.split('\n');
  const headingIdxs = headingLineIndexes(lines, parsed);
  if (!headingIdxs) return fail(500, MISALIGNED);

  // The column that the new one goes BEFORE. -1 = last.
  const doneIdx = parsed.columns.findIndex(c => c.id === 'done');
  let beforeIdx = target.custom ? doneIdx : -1;
  if (body.before !== undefined && body.before !== null) {
    if (typeof body.before !== 'string' || !body.before.trim()) return fail(400, `before must be the id or name of a column (got ${JSON.stringify(body.before)})`);
    const beforeId = normalizeColumnId(body.before);
    beforeIdx = parsed.columns.findIndex(c => c.id === beforeId);
    if (beforeIdx < 0) {
      return fail(400, `the column '${beforeId}' given in before does not exist. Columns in the file: ${parsed.columns.map(c => c.id).join(', ') || '(none)'}`);
    }
    if (target.custom && doneIdx >= 0 && beforeIdx > doneIdx) {
      return fail(400, `Done is the last step, so a column cannot be added after it. '${beforeId}' comes after Done in the file. Choose done or a column before it`);
    }
  } else if (!target.custom) {
    const targetOrder = COLUMN_DEFAULT_ORDER.indexOf(target.id);
    beforeIdx = parsed.columns.findIndex(c => COLUMN_DEFAULT_ORDER.indexOf(c.id) > targetOrder);
  }

  const out = insertBlock(lines, beforeIdx < 0 ? lines.length : headingIdxs[beforeIdx], headingLine);
  const expected = parsed.columns.map(c => c.id);
  expected.splice(beforeIdx < 0 ? expected.length : beforeIdx, 0, target.id);
  const wrong = checkResult(parsed, out, expected);
  if (wrong) return checkFailed(wrong);
  return { ok: true, out, column: target };
}

// ── Rename ──
//
// Only own columns. The id follows the name, so it usually changes, and the route moves
// the settings of the board along. An old id in a client or script then gives an error,
// never a write to another column, since the new name may not give an id that exists.
export function renameColumn(parsed: Plan, text: string, columnIdRaw: unknown, name: unknown): ColumnOpFail | ColumnRenamed {
  const columnId = normalizeColumnId(columnIdRaw);
  const colIdx = parsed.columns.findIndex(c => c.id === columnId);
  if (colIdx < 0) {
    return fail(404, `the column '${columnId}' does not exist. Columns in the file: ${parsed.columns.map(c => c.id).join(', ') || '(none)'}`);
  }
  const col = parsed.columns[colIdx];
  if (!col.custom) return fail(400, `'${col.id}' is a built-in column and cannot be renamed`);
  const nameError = columnNameError(name);
  if (nameError) return fail(400, nameError);
  const next = resolveColumn(name as string);
  if (!next.custom) {
    return fail(400, `${JSON.stringify((name as string).trim())} is the name of the built-in column ${next.name} – a column of your own cannot take it. Move the cards to ${next.id} instead.`);
  }
  if (next.id !== col.id && parsed.columns.some(c => c.id === next.id)) {
    return fail(409, `a column with the id '${next.id}' already exists (${JSON.stringify(parsed.columns.find(c => c.id === next.id)?.headingLine)})`);
  }
  const headingLine = customColumnHeadingLine(name as string);
  if (headingLine === col.headingLine) return fail(409, `the column is already named ${JSON.stringify(next.name)}`);

  const lines = text.split('\n');
  const headingIdxs = headingLineIndexes(lines, parsed);
  if (!headingIdxs) return fail(500, MISALIGNED);
  lines[headingIdxs[colIdx]] = headingLine;
  const out = lines.join('\n');
  const expected = parsed.columns.map(c => (c.id === col.id ? next.id : c.id));
  const wrong = checkResult(parsed, out, expected, { from: col.id, to: next.id });
  if (wrong) return checkFailed(wrong);
  return { ok: true, out, column: { id: next.id, name: next.name, custom: true }, previousId: col.id };
}

// ── Delete ──

// The first line that is TEXT, or null. The kinds of lines are the parser's own (rowKinds),
// the same as decide what is text in a card. A rule of its own here would let a line such
// as `<!-- a --> important text` count as a comment and be deleted. A field line also
// counts as text: there is no card that it can belong to.
export function firstTextLine(preamble: string | null): { line: string; offset: number; } | null {
  if (preamble === null) return null;
  const lines = preamble.split('\n');
  const { kinds } = rowKinds(lines);
  for (let i = 0; i < lines.length; i++) {
    if (kinds[i] === 'blank' || kinds[i] === 'rule' || kinds[i] === 'comment') continue;
    return { line: lines[i], offset: i };
  }
  return null;
}

export function deleteColumn(parsed: Plan, text: string, columnIdRaw: unknown): ColumnOpFail | ColumnDeleted {
  const columnId = normalizeColumnId(columnIdRaw);
  if (columnDef(columnId) && !TOGGLABLE_COLUMNS.has(columnId)) {
    return fail(400, message('column-protected', { column: String(columnId) }));
  }
  const colIdx = parsed.columns.findIndex(c => c.id === columnId);
  if (colIdx < 0) return fail(404, `the column '${columnId}' does not exist. Columns in the file: ${parsed.columns.map(c => c.id).join(', ') || '(none)'}`);
  const col = parsed.columns[colIdx];
  if (col.cards.length > 0) {
    return fail(409, message('column-has-cards', { column: columnId, count: col.cards.length }));
  }

  const lines = text.split('\n');
  const headingIdxs = headingLineIndexes(lines, parsed);
  if (!headingIdxs) return fail(500, MISALIGNED);
  const startLine = headingIdxs[colIdx];
  const endLine = colIdx + 1 < headingIdxs.length ? headingIdxs[colIdx + 1] : lines.length;

  // Without cards, everything under the heading is the column's preamble.
  const prose = firstTextLine(col.preamble);
  if (prose) {
    return fail(409, `the column '${columnId}' has text under its heading that is not a card `
      + `(line ${startLine + 2 + prose.offset}: ${JSON.stringify(prose.line)}). `
      + 'Deleting the column would delete the text too – move or remove it first.');
  }

  const before = lines.slice(0, startLine).join('\n').replace(/(?<!\n)\n+$/, '');
  const after = lines.slice(endLine).join('\n').replace(/^\n+/, '');
  let out = before && after ? `${before}\n\n${after}` : `${before}${after}`;
  if (!out.endsWith('\n')) out += '\n';
  const wrong = checkResult(parsed, out, parsed.columns.filter(c => c.id !== columnId).map(c => c.id));
  if (wrong) return checkFailed(wrong);
  return { ok: true, out, columnId };
}

export const __testing__ = { checkResult };
