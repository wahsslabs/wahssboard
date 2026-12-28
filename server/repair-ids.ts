// Gives an id to cards and headings that have none, and repairs broken and repeated
// ones, so that a plan can be edited by hand. A pure function: the server
// (`GET`/`POST /api/repair/:project`) writes the result under the lock and the check
// of mtime.
//
//   - A card or heading WITHOUT an Id gets a new UUID, never its derived id: that
//     can be an id that was given out before and is reused. An Id that was removed on
//     purpose is not told from a missing one.
//   - The identity is never guessed from the title. A card without an id is new.
//   - A BROKEN Id gets a new UUID. A REPEATED Id is kept by the first card that has
//     it, and the others get new ones.
//   - Only Id lines are written, and field lines with Swedish names, which become
//     English since the parser does that when it reads them. A file with Swedish
//     fields and no Id to repair is therefore written too: `wahss repair --write` is
//     the way to change the language of a file.
//   - A card with several Id lines is only reported: which one is the identity would
//     be a guess.
//   - Problems in the structure are REPORTED, never repaired.
//
// The result is checked against the original instead of trusted:
//
//   (a) the same cards in the same order, column, title and kind. A repaired card is
//       found by its new id and has no new warnings (so exactly one Id line), any
//       other card has the same id
//   (b) all ids are unique
//   (c) the result is read and written back byte for byte
//   (d) the result differs from the original only in Id lines, and in field lines
//       that are EXACTLY the translation of the original line (`translateFieldLine`)
//
// A second run on the result changes nothing.

import {
  parsePlan, serializePlan, ensureMetadataInRaw, removeMetadataInRaw, normalizeLineEndings,
  storedCardId, mintCardId, commentMask, isColumnHeadingLine, ID_KEY,
} from './parser.ts';

import { translateFieldLine } from './fields.ts';
import { fenceMask } from './checklist-line.ts';
import { teamProblems } from './team.ts';

import type { Card, Plan } from './parser.ts';
import type { Code } from './messages.ts';

/** A repair: the card, why it is repaired, and the id before and after. */
export type RepairChange = { title: string; column: string; isHeader: boolean; kind: string; oldId: string; newId: string; };

// An id without a colon must be a whole UUID, the only format that the server makes.
// An id WITH a colon was derived once and then stored (`h:…`, `<date>:…`,
// `<column>:legacy:…`) and is accepted as it is: the date was taken over as it stood,
// so a stricter check would refuse ids that existing plans rely on.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isMalformedId(id: string) {
  return !id.includes(':') && !UUID_RE.test(id);
}

// The warnings of the card, except those that the repair takes care of.
const REPAIRED_WARNINGS: readonly Code[] = ['warn-id-empty', 'warn-id-duplicate'];
const keptWarnings = (card: Card) => card.warnings.filter((_, i) => !REPAIRED_WARNINGS.includes(card.warningCodes[i].code));

// Counted with `removeMetadataInRaw`, which finds the lines in the same way as
// `ensureMetadataInRaw`, which inserts them. A regex here would be a third definition.
function idLineCount(raw: string) {
  return raw.split('\n').length - removeMetadataInRaw(raw, ID_KEY).split('\n').length;
}

function flatCards(parsed: Plan) {
  return parsed.columns.flatMap(col => col.cards.map(card => ({ col: col.id, card })));
}

function identityState(parsed: Plan) {
  return parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
}

// Why the card needs a new id. null when it is fine, or when it may not be repaired.
function diagnose(card: Card) {
  if (idLineCount(card.raw) > 1) return null;
  if (!(ID_KEY in card.metadata)) return 'missing';
  const stored = storedCardId(card);
  if (stored === null) return 'empty';
  if (isMalformedId(stored)) return 'malformed';
  if (card.id !== stored) return 'duplicate';
  return null;
}

// How many cards need a repair. Also used by the banner on the board, so that both
// agree on what is broken.
export function countIdIssues(parsed: Plan) {
  return flatCards(parsed).filter(({ card }) => diagnose(card) !== null).length;
}

// Only reports, never writes.
function structureReport(text: string, parsed: Plan) {
  const report = [];
  for (const { col, card } of flatCards(parsed)) {
    // A card in Done keeps the id of somebody who is no longer in the list (team-ops.ts). That is
    // history and nothing to repair.
    const old = col === 'done' ? card.warnings[card.warningCodes.findIndex(w => w.code === 'warn-assigned')] : undefined;
    const warnings = keptWarnings(card).filter(w => w !== old);
    if (warnings.length) report.push({ kind: 'card-warnings', id: card.id, title: card.title, column: col, warnings });
  }
  // Column headings where a reader of Markdown sees none: in an HTML comment or a code
  // block. The parser does not hide column headings, so the line IS a column, which is
  // rarely what its author meant. A comment or code block that is never closed goes on
  // to the end of the file.
  //
  // Text above the first column is free, so its headings are not reported. The lines about people
  // and agents there are read (team.ts), and one that is almost right is.
  for (const { line, lineNo, warning } of teamProblems(parsed.header)) report.push({ kind: 'team-line', line, lineNo, warnings: [warning] });
  const lines = normalizeLineEndings(text).split('\n');
  const { mask } = commentMask(lines);
  const fenced = fenceMask(lines);
  const first = lines.findIndex(l => isColumnHeadingLine(l));
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (isColumnHeadingLine(l)) {
      if (mask[i]) {
        report.push({ kind: 'column-in-comment', line: l, lineNo: i + 1,
          warnings: ['This heading stands inside an HTML comment but is still read as a column. Remove the "##" if it is not meant to be one'] });
      } else if (fenced[i]) {
        report.push({ kind: 'column-in-code-block', line: l, lineNo: i + 1,
          warnings: ['This heading stands inside a code block but is still read as a column. Remove the "##" if it is not meant to be one'] });
      }
      continue;
    }
    if (first < 0 || i < first || mask[i]) continue;
    if (/^#{5,}\s/.test(l)) {
      report.push({ kind: 'heading-level', line: l, lineNo: i + 1,
        warnings: ['This heading has more than four #, so it is read as text and not as a card'] });
    }
  }
  return report;
}

// Check (d). A line may be unchanged or exactly the translation of the original
// line, and anything else is an error. This asks the line function in fields.ts and
// not the parser, so a line that the parser changed to something OTHER than the
// translation is found here. `fieldLines` counts the translated lines.
function compareWithOriginal(original: string, out: string): { fieldLines: number; other: string | null; } {
  const withoutIds = (t: string) => t.split('\n').filter(l => idLineCount(`### x\n${l}`) === 0);
  const a = withoutIds(original);
  const b = withoutIds(out);
  if (a.length !== b.length) return { fieldLines: 0, other: `the number of lines apart from Id lines changed (${a.length} → ${b.length})` };
  let fieldLines = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (b[i] !== translateFieldLine(a[i])) return { fieldLines, other: `${JSON.stringify(a[i])} became ${JSON.stringify(b[i])}` };
    fieldLines++;
  }
  return { fieldLines, other: null };
}

// `ok:false` means that `out` must NOT be written.
//
// `lockIds` are the cards (by their present ids) that the write touches, and whose
// locks must be checked: the repaired ones, or ALL cards when field lines are
// translated. `oldId` is the id that finds the card TODAY, and the server translates
// its history to `newId`.
//
// `mint`, `setId` and `serialize` are for tests, which replace them with broken ones
// to see the checks below fail.
export function repairPlanText(text: string, {
  mint = mintCardId,
  setId = (raw, id) => ensureMetadataInRaw(raw, ID_KEY, id),
  serialize = serializePlan,
}: { mint?: () => string; setId?: (raw: string, id: string) => string; serialize?: typeof serializePlan; } = {}): { ok: boolean; out: string; changes: RepairChange[]; fieldLines: number; lockIds: string[]; structure: Record<string, unknown>[]; crlf: boolean; errors: string[]; parseError?: string; } {
  let before;
  try {
    before = parsePlan(text);
  } catch (e) {
    return { ok: false, out: text, changes: [], fieldLines: 0, lockIds: [], structure: [], crlf: false, errors: [e.message], parseError: e.message };
  }
  const normalized = normalizeLineEndings(text);
  const crlf = normalized !== text;
  const structure = structureReport(text, before);
  const beforeList = flatCards(before);
  // The original to compare with. A write adds one thing: a line break at the end.
  const expected = `${normalized}${normalized.endsWith('\n') ? '' : '\n'}`;
  // What a write WITHOUT new ids does to the file: Swedish field names become English.
  // Counted before the repair, so that a file with only that to change is not taken for
  // a finished one. A file that differs in any OTHER way is an error, never "nothing to
  // do".
  const unrepaired = compareWithOriginal(expected, serialize(before, identityState(before)));
  if (unrepaired.other !== null) {
    return { ok: false, out: text, changes: [], fieldLines: 0, lockIds: [], structure, crlf,
      errors: [`the file cannot be written back unchanged, so nothing is repaired: ${unrepaired.other}`] };
  }
  const translated = unrepaired.fieldLines;
  const allIds = beforeList.map(({ card }) => card.id);

  const used = new Set(beforeList.map(({ card }) => card.id));
  for (const { card } of beforeList) { const s = storedCardId(card); if (s !== null) used.add(s); }
  const fresh = () => {
    let id;
    do { id = mint(); } while (used.has(id));
    used.add(id);
    return id;
  };

  const changes: RepairChange[] = [];
  for (const { col, card } of beforeList) {
    const kind = diagnose(card);
    if (!kind) continue;
    const newId = fresh();
    changes.push({ title: card.title, column: col, isHeader: card.isHeader, kind, oldId: card.id, newId });
    card.raw = setId(card.raw, newId);
  }
  if (changes.length === 0 && translated === 0) {
    return { ok: true, out: text, changes, fieldLines: 0, lockIds: [], structure, crlf, errors: [] };
  }

  const errors = [];
  const out = serializePlan(before, identityState(before));
  const after = parsePlan(out);
  const afterList = flatCards(after);
  const orig = flatCards(parsePlan(text)); // `before` was changed above
  const changedAt = new Map();
  {
    let ci = 0;
    orig.forEach(({ card }, i) => {
      if (ci < changes.length && changes[ci].oldId === card.id) changedAt.set(i, changes[ci++]);
    });
  }

  // (a)
  if (afterList.length !== orig.length) {
    errors.push(`the number of cards changed: ${orig.length} before, ${afterList.length} after`);
  } else {
    for (let i = 0; i < orig.length; i++) {
      const f = orig[i], e = afterList[i];
      const where = `card ${i + 1} ("${f.card.title}")`;
      if (e.col !== f.col) errors.push(`${where}: column ${f.col} → ${e.col}`);
      if (e.card.title !== f.card.title) errors.push(`${where}: the title changed`);
      if (e.card.isHeader !== f.card.isHeader) {
        errors.push(`${where}: ${f.card.isHeader ? 'a heading became a card' : 'a card became a heading'}`);
      }
      const ch = changedAt.get(i);
      if (ch) {
        if (e.card.id !== ch.newId) errors.push(`${where}: it is read as ${e.card.id}, not as its new id ${ch.newId}`);
        if (storedCardId(e.card) !== ch.newId) errors.push(`${where}: the stored id is ${storedCardId(e.card)}, not ${ch.newId}`);
        // More than one Id line gives the warning `warn-id-lines`, so this also checks that
        // there is exactly one.
        const earlier = keptWarnings(f.card);
        if (JSON.stringify(e.card.warnings) !== JSON.stringify(earlier)) {
          errors.push(`${where}: the warnings changed: ${JSON.stringify(earlier)} → ${JSON.stringify(e.card.warnings)}`);
        }
      } else if (e.card.id !== f.card.id) {
        // The other lines of an unchanged card are checked by (d).
        errors.push(`${where}: id ${f.card.id} → ${e.card.id}`);
      }
    }
  }
  if (changedAt.size !== changes.length) errors.push('the repairs could not be matched with the cards');

  // (b)
  if (new Set(afterList.map(x => x.card.id)).size !== afterList.length) errors.push('the ids are not unique after the repair');

  // (c)
  if (serializePlan(after, identityState(after)) !== out) errors.push('the result does not read back byte for byte');

  // (d)
  const final = compareWithOriginal(expected, out);
  if (final.other !== null) {
    errors.push(`the result differs from the original in more than the Id lines and the translated field lines: ${final.other}`);
  }

  const lockIds = translated > 0 ? allIds : changes.map(ch => ch.oldId);
  return { ok: errors.length === 0, out, changes, fieldLines: translated, lockIds, structure, crlf, errors };
}
