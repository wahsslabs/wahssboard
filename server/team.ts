// Who can take a card: the people and agents, the same in every project. They are the list `team` in
// config.json (project-registry.ts), one entry for each:
//
//   { "id": "codex", "kind": "agent", "name": "Codex" }
//
// PLAN.md only has the id, in `Assigned` on a card. The id never changes, and the name is only
// shown. So a plan is read in the same way on every computer, also where nobody has the list.
//
// `human` and `code` are always there, also without an entry. An entry for one of them only gives it
// a name.
//
// The file can be edited by hand. An entry that is not right is not read, and it stays in the file as
// it is when the list is changed.
//
// How somebody is added, renamed and removed: team-ops.ts.

import { AUTHOR } from './card-comments.ts';
import { canonicalFieldValue, VALID_ASSIGNED } from './fields.ts';
import { orList } from './messages.ts';
import type { Code, Params } from './messages.ts';

export type Kind = 'person' | 'agent';
/** `name` is null for a built-in one that has no name of its own. */
export interface Member { id: string; kind: Kind; name: string | null; builtIn: boolean; }

const ID_RE = new RegExp(`^${AUTHOR}$`);

// Words that mean something else, so they can be neither an id nor a name: `me`, `unknown` and
// `terminal` are writers of a change, and the others mean the reader, nobody or everybody. `ingen`
// is the filter's value for a card without an assignee, and the board shows `Unassigned`.
const RESERVED = [
  'me', 'unknown', 'terminal', 'none', 'nobody', 'all', 'you', 'unassigned', 'anyone', 'everyone',
  'ingen', 'du', 'alla', 'ej tilldelad',
];

// Changes through the MCP server are signed with this id, also when nobody has added it. So it is
// always an agent, and nobody else can have it as their name.
export const MCP_WRITER = 'chat';

// null: the entry decides. The kind decides who can sign as an agent.
const fixedKind = (id: string): Kind | null => (id === 'human' ? 'person' : VALID_ASSIGNED.includes(id) || id === MCP_WRITER ? 'agent' : null);

// ── The name ──
//
// Letters and digits in any script and a few signs. No tag, no escape sequence for a terminal and
// no mark that turns the direction of the text can be written with them. Some letters and marks are
// invisible (U+3164, U+FE0F), and those are not allowed either.
export const NAME_MAX = 40;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'’&()+/_-]*$/u;
const INVISIBLE_RE = /\p{Default_Ignorable_Code_Point}/u;

/** The name as it is written: one form of Unicode, no space around it and one between the words. */
export const cleanName = (name: string) => name.normalize('NFC').trim().replace(/ +/g, ' ');

// Two names with the same key look the same, and are the same name.
const nameKey = (name: string) => cleanName(name).toLowerCase().replaceAll('’', "'");

/** `error` is for the command line and the API. The board has a text of its own for `code` (messages.ts). */
export type Problem = { error: string; code?: Code; params?: Params; };
const reserved = (what: string, word: string): Problem => ({ error: `the ${what} "${word}" has a meaning of its own and cannot be used`, code: 'team-reserved', params: { word } });

/** What is wrong with the name, or null. */
export function nameProblem(name: unknown): Problem | null {
  if (typeof name !== 'string') return { error: `the name must be a string (got ${JSON.stringify(name)})` };
  const clean = cleanName(name);
  if (!clean) return { error: 'the name cannot be empty', code: 'team-name-empty' };
  if ([...clean].length > NAME_MAX) return { error: `the name can have at most ${NAME_MAX} characters`, code: 'team-name-long', params: { max: NAME_MAX } };
  if (RESERVED.includes(nameKey(clean))) return reserved('name', clean);
  if (NAME_RE.test(clean) && !INVISIBLE_RE.test(clean)) return null;
  return { error: 'a name starts with a letter or a digit, and can then also have spaces and . , \' & ( ) + / _ -', code: 'team-name-signs' };
}

export function idProblem(id: unknown): Problem | null {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    return { error: `an id has the lower-case letters a to z, digits, dots, hyphens and underscores, starts with a letter and has at most 32 characters (got ${JSON.stringify(id)})`, code: 'team-id-signs' };
  }
  return RESERVED.includes(id) ? reserved('id', id) : null;
}

// `Åsa Öberg` gives `asa-oberg`. null when it takes a guess: a letter that is not an accented a to z
// (`Søren`), a digit first, too long, or a word that is reserved.
export function idFromName(name: string): string | null {
  const plain = cleanName(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replaceAll('’', "'").toLowerCase();
  if (/[^ -~]/.test(plain)) return null;
  const id = plain.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return idProblem(id) === null ? id : null;
}

// ── Reading ──

/** Can somebody with this id be of this kind? */
export const kindFits = (id: string, kind: Kind) => (fixedKind(id) ?? kind) === kind;

/** An entry as it stands in config.json, or null when it is not right. */
export function readEntry(entry: unknown): Member | null {
  const { id, kind, name } = (entry ?? {}) as Record<string, unknown>;
  if (idProblem(id) !== null || nameProblem(name) !== null || (kind !== 'person' && kind !== 'agent')) return null;
  if (!kindFits(id as string, kind)) return null;
  return { id: id as string, kind, name: cleanName(name as string), builtIn: VALID_ASSIGNED.includes(id as string) };
}

/** The built-in ones and then the entries. Of two entries with the same id the last one is read. */
export function readTeam(entries: unknown[] = []): Member[] {
  const byId = new Map<string, Member>(VALID_ASSIGNED.map(id => [id, { id, kind: fixedKind(id) as Kind, name: null, builtIn: true }]));
  for (const entry of entries) {
    const member = readEntry(entry);
    if (member) byId.set(member.id, member);
  }
  return [...byId.values()];
}

/** The word as an id, in lower case. null when nobody can have it as their id. */
export function asId(word: string): string | null {
  const id = word.toLowerCase();
  return idProblem(id) === null ? id : null;
}

// What `Assigned` on a card means, without the list: the same text gives the same model everywhere.
// Something that is not an id stays as it is, and the parser warns.
export const readAssignee = (value: string) => canonicalFieldValue('Assigned', value) ?? asId(value) ?? value;

// ── Who is meant? ──

// The author of a comment from an agent that says who it is (`X-Wahss-Agent`). Only an AGENT in the
// list, so nobody can sign as a person. null: the client decides, as for everybody else.
export const signingAgent = (team: Member[], id: unknown): string | null =>
  team.find(m => m.kind === 'agent' && m.id === id)?.id ?? null;

// The id for what stands in a request: the id itself or `människa`, in any case, and then a name that
// exactly one has. An id always goes before a name. null when nobody is meant, or more than one.
export function assigneeId(team: Member[], value: string): string | null {
  const id = canonicalFieldValue('Assigned', value) ?? value.toLowerCase();
  if (team.some(m => m.id === id)) return id;
  const named = team.filter(m => m.name !== null && nameKey(m.name) === nameKey(value));
  return named.length === 1 ? named[0].id : null;
}

// The list for a message. A long one is cut.
const SHOWN = 20;
export const toShow = (team: Member[], show: (m: Member) => string) => [...team.slice(0, SHOWN).map(show), ...(team.length > SHOWN ? [`${team.length - SHOWN} more`] : [])];

export const unknownAssignee = (team: Member[], value: unknown) =>
  `unknown assignee '${value}'. It should be ${orList(toShow(team, m => m.id))}. To add somebody: wahss team add person|agent "Name"`;

// Is the name or the id already another one's? With two that answer to the same word, a card could
// go to the wrong one.
export function takenBy(team: Member[], id: string, word: string): Member | undefined {
  const builtIn = canonicalFieldValue('Assigned', cleanName(word));
  // The one that signs through the MCP server is not always in the list.
  const signs: Member[] = team.some(m => m.id === MCP_WRITER) ? [] : [{ id: MCP_WRITER, kind: 'agent', name: null, builtIn: false }];
  return [...team, ...signs].find(m => m.id !== id && (m.id === builtIn || m.id === nameKey(word) || (m.name !== null && nameKey(m.name) === nameKey(word))));
}
