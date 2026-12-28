// Adding, renaming and deleting a person or an agent (team.ts). Pure functions, like those for
// columns: index.ts reads the file, checks mtime and writes `out`.
//
// `text` is the serialized plan (`withPlan` in index.ts), and it is read again here: the plan that
// was read from the file can differ from it in the line break at the end. The list is before the
// first column, so a line of the header has the same number in the text.
//
// Such a change touches its own line and at most one blank line. That is CHECKED before the write:
// the result is read with the parser, and every column, every card and the rest of the header must
// be as before. If they are not, nothing is written.
//
// A card outside Done never loses its assignee either. The card may have the NAME, written by hand,
// and a new name would then lead nowhere. The card is not ours to change, so the answer lists it.
// Cards in Done and comments keep what they have, since they are history.

import { parsePlan } from './parser.ts';
import type { Card, Plan } from './parser.ts';
import { commentMask } from './checklist-line.ts';
import { assigneeId, cleanName, couldBeId, formatTeamLine, hiddenLines, idFromName, idProblem, nameProblem, takenBy, teamLines, toShow } from './team.ts';
import type { Member, Problem } from './team.ts';
import type { Code, Params } from './messages.ts';

export type TeamCard = { id: string; title: string; column: string; };
export type TeamOpFail = { ok: false; status: number; cards?: TeamCard[]; } & Problem;
/** `gained`: the cards that had a word nobody answered to, and now are the member's. */
export type TeamOpDone = { ok: true; out: string; member: Member; gained: { open: number; done: number; }; };

const fail = (status: number, error: string, code?: Code, params?: Params, cards?: TeamCard[]): TeamOpFail =>
  ({ ok: false, status, error, ...(code ? { code } : {}), ...(params ? { params } : {}), ...(cards ? { cards } : {}) });
const refuse = (status: number, problem: Problem): TeamOpFail => ({ ok: false, status, ...problem });
// Somebody in a text on the board. The board has the label for the id in its own language.
const whoIs = (m: Member): Params => ({ id: m.id, who: m.name ?? m.id });
const titles = (cards: { title: string; }[]) => cards.slice(0, 5).map(k => k.title).join(' · ') + (cards.length > 5 ? ' · …' : '');
const label = (m: Member) => (m.name === null ? m.id : `${m.id} (${m.name})`);
const listed = (team: Member[]) => toShow(team, label).join(', ');

// ── The check before the write ──

// Not `trim`: a byte order mark is something that must stay where it is.
const isBlank = (line: string) => /^[ \t]*$/.test(line);

function checkResult(before: Plan, after: Plan, id: string, expected: Member[]): string | null {
  if (JSON.stringify(after.team) !== JSON.stringify(expected)) return 'the list would not be read back as written';
  const body = (plan: Plan) => JSON.stringify(plan.columns.map(c => [c.id, c.headingLine, c.preamble, c.tail, c.cards.map(k => [k.id, k.title, k.isHeader, k.raw])]));
  if (body(after) !== body(before)) return 'the cards or the columns would change';
  const rest = (plan: Plan) => {
    const own = new Set(teamLines(plan.header).filter(t => t.member.id === id).map(t => t.at));
    const others = (plan.header ?? '').split('\n').filter((_, i) => !own.has(i));
    return { text: JSON.stringify(others.filter(l => !isBlank(l))), blank: plan.header === null ? 0 : others.filter(isBlank).length };
  };
  const [was, is] = [rest(before), rest(after)];
  if (was.text !== is.text || Math.abs(was.blank - is.blank) > 1) return 'the text before the first column would change';
  return null;
}

// The cards outside Done whose assignee would no longer be the same. It can be nobody, and also
// somebody else: with `Agent kim: Kim` and `Agent bot: Kim` in the file, a card with `kim` would go
// to `bot` when `kim` is deleted.
function cardsThatLose(before: Plan, after: Plan): { card: Card; column: string; }[] {
  const found: { card: Card; column: string; }[] = [];
  before.columns.forEach((column, c) => {
    if (column.id === 'done') return;
    column.cards.forEach((card, i) => {
      const was = card.assigned;
      if (was === null || !before.team.some(m => m.id === was)) return;
      const now = after.columns[c].cards[i].assigned;
      if (now !== was || !after.team.some(m => m.id === now)) found.push({ card, column: column.id });
    });
  });
  return found;
}

// Somebody wrote `Assigned: Robin` by hand, and now there is a Robin. That is as it should be, but it
// is said.
function cardsGained(before: Plan, after: Plan, id: string): TeamOpDone['gained'] {
  const gained = { open: 0, done: 0 };
  before.columns.forEach((column, c) => column.cards.forEach(({ assigned }, i) => {
    if (assigned === null || before.team.some(m => m.id === assigned) || after.columns[c].cards[i].assigned !== id) return;
    gained[column.id === 'done' ? 'done' : 'open']++;
  }));
  return gained;
}

function finish(before: Plan, lines: string[], member: Member, expected: Member[], refusal: (names: string, count: number) => string, code?: Code, params?: Params): TeamOpFail | TeamOpDone {
  const joined = lines.join('\n');
  const out = joined.endsWith('\n') ? joined : `${joined}\n`;
  let after: Plan;
  try { after = parsePlan(out); } catch (e) { return fail(500, `the list was not changed: the result could not be read back: ${(e as Error).message}`); }
  const wrong = checkResult(before, after, member.id, expected);
  if (wrong) return fail(500, `the list was not changed: ${wrong}. Nothing was saved`);
  const lost = cardsThatLose(before, after).map(({ card, column }) => ({ id: card.id, title: card.title, column }));
  if (lost.length) {
    const names = lost.slice(0, 10).map(k => `"${k.title}" (${k.id}) in ${k.column}`).join(', ');
    return fail(409, `${refusal(lost.length > 10 ? `${names} and ${lost.length - 10} more` : names, lost.length)}. Nothing was saved`, code, { ...params, count: lost.length, cards: titles(lost) }, lost);
  }
  return { ok: true, out, member, gained: cardsGained(before, after, member.id) };
}
const byName = (member: Member) => (names: string) =>
  `these cards have the name ${JSON.stringify(member.name)} and not the id, and would lose their assignee: ${names}. Give them the id first, with wahss edit CARD-ID --assigned ${member.id}`;

// ── Lines ──

// The line after everything that belongs to the list item on line `at`: indented lines, also after
// a blank one, text that goes on directly below it, and the rest of a comment or a code block that
// starts there.
const STARTS_OWN_BLOCK = /^(?:[-*+]|\d{1,9}[.)])\s|^#|^---|^<!--|^`{3}|^~{3}/;
function endOfItem(lines: string[], at: number, end: number): number {
  const hidden = hiddenLines(lines.slice(0, end));
  let after = at + 1, inBlock = false;
  for (let i = at + 1; i < end; i++) {
    if (isBlank(lines[i])) continue;
    inBlock &&= hidden[i];
    if (!inBlock && !/^[ \t]/.test(lines[i]) && (i !== after || STARTS_OWN_BLOCK.test(lines[i]))) break;
    after = i + 1;
    inBlock = hidden[i];
  }
  return after;
}

const headerLength = (parsed: Plan) => (parsed.header === null ? 0 : parsed.header.split('\n').length);

// The new line goes after the last one in the list, otherwise last in the header with a blank line
// before it, or first in a file that starts with a column. null when nothing there is read.
function insertLine(parsed: Plan, lines: string[], line: string): string[] | null {
  const end = headerLength(parsed);
  const last = teamLines(parsed.header).pop();
  let at = last ? endOfItem(lines, last.at, end) : end;
  let added = [line];
  if (!last) {
    while (at > 0 && isBlank(lines[at - 1])) at--;
    if (parsed.header === null) added = [line, ''];
    else if (at > 0) added = ['', line];
  }
  const out = [...lines.slice(0, at), ...added, ...lines.slice(at)];
  return hiddenLines(out.slice(0, end + added.length))[at + added.indexOf(line)] ? null : out;
}
function hiddenFail(parsed: Plan): TeamOpFail {
  const what = commentMask((parsed.header ?? '').split('\n')).unclosed ? 'an HTML comment' : 'a code block';
  return fail(400, `the text before the first column in PLAN.md has ${what} that is never closed, so the line would not be read. Nothing was saved. Close it first`, 'team-header-open');
}

function takenFail(member: Member, word: string): TeamOpFail {
  return fail(409, `${JSON.stringify(word)} already means ${label(member)}. Nothing was saved. Choose another word, so that a card cannot go to the wrong one`, 'team-taken', { ...whoIs(member), word });
}

// ── Add ──

// A card keeps the id of somebody who was deleted, in Done always. The same id, or a name that reads
// the same, would silently make those cards the new one's. Only the id that was asked for does that:
// it says that they are the same, or that the word on the cards was meant for the new one.
function inheritedFail(parsed: Plan, member: Member, askedFor: unknown): TeamOpFail | null {
  const team = [...parsed.team, member];
  const cards = parsed.columns.flatMap(c => c.cards.flatMap(({ id, title, assigned }) => {
    if (assigned === null || assigneeId(parsed.team, assigned) !== null || assigneeId(team, assigned) !== member.id) return [];
    const word = assigned.toLowerCase();
    return couldBeId(word) && word !== askedFor ? [{ word, card: { id, title, column: c.id } }] : [];
  }));
  if (!cards.length) return null;
  const [{ word }] = cards;
  const same = cards.filter(k => k.word === word).map(k => k.card);
  const count = `${same.length} ${same.length === 1 ? 'card is' : 'cards are'}`;
  // With another id, the name would still lead the cards to the new one.
  const byName = assigneeId([...parsed.team, { ...member, id: '' }], word) !== null;
  return fail(409, `${count} already assigned to "${word}", in Done or elsewhere, and would go to the new one. Nothing was saved. `
    + `To give them to the new one: --id ${word}. For somebody else: ${byName ? 'another name, and' : '--id with'} another id`, 'team-id-on-cards', { id: word, count: same.length }, same);
}

export function addMember(text: string, body: { kind?: unknown; name?: unknown; id?: unknown; }): TeamOpFail | TeamOpDone {
  const parsed = parsePlan(text);
  const { kind } = body;
  if (kind !== 'person' && kind !== 'agent') return fail(400, `kind must be "person" or "agent" (got ${JSON.stringify(kind)})`);
  const wrongName = nameProblem(body.name);
  if (wrongName) return refuse(400, wrongName);
  const name = cleanName(body.name as string);
  const given = body.id !== undefined && body.id !== null;
  const id = given ? body.id : idFromName(name);
  if (id === null) return fail(400, `no id can be made from the name ${JSON.stringify(name)} without a guess. Nothing was saved. Choose one, for example: wahss team add ${kind} "${name}" --id kim`, 'team-id-needed');
  const wrongId = idProblem(id);
  if (wrongId) return refuse(400, wrongId);

  const same = parsed.team.find(m => m.id === id);
  if (same) {
    return fail(409, `there is already somebody with the id "${same.id}": ${label(same)}. Nothing was saved. `
      + `To change the name: wahss team rename ${same.id} "${name}". For somebody else: --id with another id`, 'team-id-taken', whoIs(same));
  }
  const member: Member = { id: id as string, kind, name, builtIn: false };
  for (const word of [name, member.id]) {
    const other = takenBy(parsed.team, member.id, word);
    if (other) return takenFail(other, word);
  }
  const inherited = inheritedFail(parsed, member, given ? id : null);
  if (inherited) return inherited;
  const lines = insertLine(parsed, text.split('\n'), formatTeamLine({ ...member, name }));
  if (!lines) return hiddenFail(parsed);
  return finish(parsed, lines, member, [...parsed.team, member], names => `the new line would change who has these cards: ${names}`, 'team-cards-would-move');
}

// ── Rename and delete ──

// `who` is an id or a name.
function find(parsed: Plan, who: unknown): TeamOpFail | { ok: true; member: Member; at: number | null; } {
  const id = typeof who === 'string' ? assigneeId(parsed.team, who) : null;
  const member = parsed.team.find(m => m.id === id);
  if (!member) return fail(404, `there is nobody called ${JSON.stringify(who)}. The list has: ${listed(parsed.team)}`, 'team-unknown', { who: String(who) });
  const own = teamLines(parsed.header).filter(t => t.member.id === id);
  // The last one is read, so changing one of them could leave another to be read instead.
  if (own.length > 1) {
    return fail(409, `the id "${member.id}" is on several lines in PLAN.md: ${own.map(t => t.at + 1).join(', ')}. Nothing was saved. Remove all but one of them first`, 'team-id-lines', { id: member.id, lines: own.map(t => t.at + 1).join(', ') });
  }
  return { ok: true, member, at: own.length ? own[0].at : null };
}

export function renameMember(text: string, who: unknown, newName: unknown): TeamOpFail | TeamOpDone {
  const parsed = parsePlan(text);
  const wrongName = nameProblem(newName);
  if (wrongName) return refuse(400, wrongName);
  const found = find(parsed, who);
  if (!found.ok) return found;
  const name = cleanName(newName as string);
  if (found.member.name === name) return fail(409, `${found.member.id} already has the name ${JSON.stringify(name)}`, 'team-name-same', whoIs(found.member));
  const other = takenBy(parsed.team, found.member.id, name);
  if (other) return takenFail(other, name);
  const member = { ...found.member, name };
  let lines: string[] | null = text.split('\n');
  // Without a line it is a built-in one that has no name yet.
  if (found.at === null) lines = insertLine(parsed, lines, formatTeamLine(member));
  else lines[found.at] = formatTeamLine(member);
  if (!lines) return hiddenFail(parsed);
  return finish(parsed, lines, member, parsed.team.map(m => (m.id === member.id ? member : m)), byName(found.member), 'team-name-on-cards', whoIs(found.member));
}

// A built-in one is never gone: only its line and its name are.
export function deleteMember(text: string, who: unknown): TeamOpFail | TeamOpDone {
  const parsed = parsePlan(text);
  const found = find(parsed, who);
  if (!found.ok) return found;
  const { member, at } = found;
  if (at === null) return fail(400, `${member.id} is built in and has no name to delete`, 'team-no-name', whoIs(member));
  const lines = text.split('\n');
  const end = headerLength(parsed);
  if (endOfItem(lines, at, end) > at + 1) {
    return fail(409, `there is text under this line that belongs to it (line ${at + 2} in PLAN.md), and it would end up under another one. Nothing was saved. Move or delete that text first`, 'team-text-below', { line: at + 2 });
  }
  lines.splice(at, 1);
  // The blank line that was added with the first line of the list, so that two do not remain. One
  // with a space or a tab in it is not ours.
  if (at < lines.length - 1 && at < end - 1 && lines[at] === '' && (at === 0 || isBlank(lines[at - 1]))) lines.splice(at, 1);
  const left = member.builtIn ? { ...member, name: null } : null;
  const expected = parsed.team.flatMap(m => (m.id !== member.id ? [m] : left ? [left] : []));
  return finish(parsed, lines, left ?? member, expected, left ? byName(member)
    : (names, count) => `${label(member)} has ${count} ${count === 1 ? 'card' : 'cards'} outside Done: ${names}. Give them to somebody else first`,
  left ? 'team-name-on-cards' : 'team-has-cards', whoIs(member));
}

export const __testing__ = { checkResult, finish };
