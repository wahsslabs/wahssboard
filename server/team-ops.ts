// Adding, renaming and removing a person or an agent (team.ts). Pure functions: index.ts reads the
// list and the cards, and saves `entries` in config.json. A plan is never written.
//
// `entries` is the list as it stands in the file. Only the entry in question is changed, and one that
// cannot be read stays as it is.
//
// `cards` are the cards with an assignee in every project. Nobody with a card outside Done can be
// removed. Cards in Done and comments keep the id, since they are history.

import { assigneeId, cleanName, idFromName, idProblem, kindFits, nameProblem, readEntry, readTeam, takenBy, toShow } from './team.ts';
import type { Member, Problem } from './team.ts';
import type { Code, Params } from './messages.ts';

export type TeamCard = { project: string; id: string; title: string; column: string; };
export type AssignedCard = TeamCard & { assigned: string; };
export type TeamOpFail = { ok: false; status: number; cards?: TeamCard[]; } & Problem;
/** `gained`: how many cards already had the id of the new one, Done included. Left out when none had. */
export type TeamOpDone = { ok: true; entries: unknown[]; member: Member; gained?: number; };

const fail = (status: number, error: string, code?: Code, params?: Params, cards?: TeamCard[]): TeamOpFail =>
  ({ ok: false, status, error, ...(code ? { code } : {}), ...(params ? { params } : {}), ...(cards ? { cards } : {}) });
const refuse = (status: number, problem: Problem): TeamOpFail => ({ ok: false, status, ...problem });
// Somebody in a text on the board. The board has the label for the id in its own language.
const whoIs = (m: Member): Params => ({ id: m.id, who: m.name ?? m.id });
const label = (m: Member) => (m.name === null ? m.id : `${m.id} (${m.name})`);
const plural = (count: number) => `${count} ${count === 1 ? 'card' : 'cards'}`;
const cardsOf = (cards: AssignedCard[], id: string): TeamCard[] =>
  cards.filter(k => k.assigned === id).map(({ project, id: cardId, title, column }) => ({ project, id: cardId, title, column }));
// The first ones, for a message.
const some = (cards: TeamCard[], max: number, sep: string, more: string, show: (k: TeamCard) => string) =>
  cards.slice(0, max).map(show).join(sep) + (cards.length > max ? more : '');

function takenFail(member: Member, word: string): TeamOpFail {
  return fail(409, `${JSON.stringify(word)} already means ${label(member)}. Nothing was saved. Choose another word, so that a card cannot go to the wrong one`, 'team-taken', { ...whoIs(member), word });
}

export function addMember(entries: unknown[], body: { kind?: unknown; name?: unknown; id?: unknown; }, cards: AssignedCard[]): TeamOpFail | TeamOpDone {
  const team = readTeam(entries);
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

  const same = team.find(m => m.id === id);
  if (same) {
    return fail(409, `there is already somebody with the id "${same.id}": ${label(same)}. Nothing was saved. `
      + `To change the name: wahss team rename ${same.id} "${name}". For somebody else: --id with another id`, 'team-id-taken', whoIs(same));
  }
  if (!kindFits(id as string, kind)) {
    return fail(400, `${JSON.stringify(id)} signs what the MCP server writes, so it must be an agent. Nothing was saved. For a person, choose another name`, 'team-reserved', { word: id as string });
  }
  const member: Member = { id: id as string, kind, name, builtIn: false };
  for (const word of [name, member.id]) {
    const other = takenBy(team, member.id, word);
    if (other) return takenFail(other, word);
  }
  // A card keeps the id of somebody who was removed, or got it on another computer. Those cards would
  // silently be the new one's, so the id has to be asked for.
  const inherited = cardsOf(cards, member.id);
  if (inherited.length && !given) {
    return fail(409, `${plural(inherited.length)} ${inherited.length === 1 ? 'is' : 'are'} already assigned to "${member.id}", in Done or elsewhere, and would go to the new one. Nothing was saved. `
      + `To give them to the new one: --id ${member.id}. For somebody else: --id with another id`, 'team-id-on-cards', { id: member.id, count: inherited.length }, inherited);
  }
  return { ok: true, entries: [...entries, { id: member.id, kind, name }], member, ...(inherited.length ? { gained: inherited.length } : {}) };
}

// `who` is an id or a name.
function find(team: Member[], who: unknown): TeamOpFail | { ok: true; member: Member; } {
  const id = typeof who === 'string' ? assigneeId(team, who) : null;
  const member = team.find(m => m.id === id);
  return member ? { ok: true, member }
    : fail(404, `there is nobody called ${JSON.stringify(who)}. The list has: ${toShow(team, label).join(', ')}`, 'team-unknown', { who: String(who) });
}

export function renameMember(entries: unknown[], who: unknown, newName: unknown): TeamOpFail | TeamOpDone {
  const team = readTeam(entries);
  const wrongName = nameProblem(newName);
  if (wrongName) return refuse(400, wrongName);
  const found = find(team, who);
  if (!found.ok) return found;
  const { id, kind, name: oldName } = found.member;
  const name = cleanName(newName as string);
  if (oldName === name) return fail(409, `${id} already has the name ${JSON.stringify(name)}`, 'team-name-same', whoIs(found.member));
  const other = takenBy(team, id, name);
  if (other) return takenFail(other, name);
  // Without an entry it is a built-in one that has no name yet.
  const renamed = oldName === null ? [...entries, { id, kind, name }]
    : entries.map(entry => (readEntry(entry)?.id === id ? { ...(entry as object), name } : entry));
  return { ok: true, entries: renamed, member: { ...found.member, name } };
}

// A built-in one is never gone: only its name is.
export function deleteMember(entries: unknown[], who: unknown, cards: AssignedCard[]): TeamOpFail | TeamOpDone {
  const found = find(readTeam(entries), who);
  if (!found.ok) return found;
  const { member } = found;
  if (member.name === null) return fail(400, `${member.id} is built in and has no name to delete`, 'team-no-name', whoIs(member));
  const left = member.builtIn ? [] : cardsOf(cards.filter(k => k.column !== 'done'), member.id);
  if (left.length) {
    return fail(409, `${label(member)} has ${plural(left.length)} outside Done: ${some(left, 10, ', ', ` and ${left.length - 10} more`, k => `"${k.title}" (${k.id}) in ${k.column} in ${k.project}`)}. Nothing was saved. Give them to somebody else first`,
      'team-has-cards', { ...whoIs(member), count: left.length, cards: some(left, 5, '\n', `\n… +${left.length - 5}`, k => `• ${k.title} (${k.project})`) }, left);
  }
  return { ok: true, entries: entries.filter(entry => readEntry(entry)?.id !== member.id), member: member.builtIn ? { ...member, name: null } : member };
}
