// Who can take a card: the people and agents of a project. They are lines in the text of PLAN.md
// before the first column, one for each:
//
//   - **Person human:** Robin
//   - **Agent codex:** Codex
//
// The line is a permanent file format. The id never changes and is what `Assigned` has on a card.
// The name is only shown.
//
// `human`, `code`, `chat` and `design` are always there, also without a line. A line for one of
// them only gives it a name. A plan without any line is read exactly as before there was a list.
//
// Everything in a line comes from a file that somebody else may have written. A name outside the
// allowed characters makes the line ordinary text, both when it is read and when it is written. A
// line that is not read is never changed. `wahss repair` mentions it (`teamProblems`).
//
// How lines are added, changed and removed: team-ops.ts.

import { AUTHOR } from './card-comments.ts';
import { commentMask, fenceMask } from './checklist-line.ts';
import { canonicalFieldValue, VALID_ASSIGNED } from './fields.ts';
import { orList } from './messages.ts';
import type { Code, Params } from './messages.ts';

export type Kind = 'person' | 'agent';
/** `name` is null for a built-in one that has no line. */
export interface Member { id: string; kind: Kind; name: string | null; builtIn: boolean; }

const LINE_RE = new RegExp(`^- \\*\\*(Person|Agent) (${AUTHOR}):\\*\\* (\\S.*)$`);
const ID_RE = new RegExp(`^${AUTHOR}$`);

// Words that mean something else, so they can be neither an id nor a name: `me`, `unknown` and
// `terminal` are writers of a change, and the others mean the reader, nobody or everybody. `ingen`
// is the filter's value for a card without an assignee, and the board shows `Unassigned`.
const RESERVED = [
  'me', 'unknown', 'terminal', 'none', 'nobody', 'all', 'you', 'unassigned', 'anyone', 'everyone',
  'ingen', 'du', 'alla', 'ej tilldelad',
];

const builtInKind = (id: string): Kind | null => (VALID_ASSIGNED.includes(id) ? (id === 'human' ? 'person' : 'agent') : null);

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
export const nameError = (name: unknown) => nameProblem(name)?.error ?? null;

export function idProblem(id: unknown): Problem | null {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    return { error: `an id has the lower-case letters a to z, digits, dots, hyphens and underscores, starts with a letter and has at most 32 characters (got ${JSON.stringify(id)})`, code: 'team-id-signs' };
  }
  return RESERVED.includes(id) ? reserved('id', id) : null;
}
export const idError = (id: unknown) => idProblem(id)?.error ?? null;

// `Åsa Öberg` gives `asa-oberg`. null when it takes a guess: a letter that is not an accented a to z
// (`Søren`), a digit first, too long, or a word that is reserved.
export function idFromName(name: string): string | null {
  const plain = cleanName(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replaceAll('’', "'").toLowerCase();
  if (/[^ -~]/.test(plain)) return null;
  const id = plain.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return idError(id) === null ? id : null;
}

// ── Reading ──

/** Which lines are in an HTML comment or a code block, where nothing is read. */
export function hiddenLines(lines: string[]): boolean[] {
  const { mask } = commentMask(lines);
  // A fence in a comment does not open a code block.
  const fenced = fenceMask(lines.map((line, i) => (mask[i] ? '' : line)));
  return lines.map((_, i) => mask[i] || fenced[i]);
}

function parseTeamLine(line: string): Member | null {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  const [, word, id, name] = m;
  if (idError(id) !== null || nameError(name) !== null) return null;
  const kind = word === 'Person' ? 'person' : 'agent';
  const own = builtInKind(id);
  // The kind decides who can sign as an agent, so a line cannot change it for a built-in one.
  if (own !== null && own !== kind) return null;
  return { id, kind, name: cleanName(name), builtIn: own !== null };
}

export const formatTeamLine = ({ id, kind, name }: Pick<Member, 'id' | 'kind'> & { name: string; }) => `- **${kind === 'person' ? 'Person' : 'Agent'} ${id}:** ${name}`;

/** The lines that are read, in the order of the file. `at` is the line of the file, from 0. */
export function teamLines(header: string | null): { at: number; member: Member; }[] {
  if (header === null) return [];
  const lines = header.split('\n');
  const hidden = hiddenLines(lines);
  return lines.flatMap((line, at) => {
    const member = hidden[at] ? null : parseTeamLine(line);
    return member ? [{ at, member }] : [];
  });
}

/** The built-in ones and then the lines. Of two lines with the same id the last one is read. */
export function readTeam(header: string | null): Member[] {
  const byId = new Map<string, Member>(VALID_ASSIGNED.map(id => [id, { id, kind: builtInKind(id) as Kind, name: null, builtIn: true }]));
  for (const { member } of teamLines(header)) byId.set(member.id, member);
  return [...byId.values()];
}

// ── Who is meant? ──

// Every card asks, and a file from somebody else can have many cards and a long list, so the ids and
// the names are only gone through once for each list. A name that several have is null.
const lookups = new WeakMap<Member[], { ids: Set<string>; names: Map<string, string | null>; }>();
function lookup(team: Member[]) {
  let found = lookups.get(team);
  if (!found) {
    found = { ids: new Set(team.map(m => m.id)), names: new Map() };
    for (const { id, name } of team) if (name !== null) found.names.set(nameKey(name), found.names.has(nameKey(name)) ? null : id);
    lookups.set(team, found);
  }
  return found;
}
export const inTeam = (team: Member[], id: string) => lookup(team).ids.has(id);

// The author of a comment from an agent that says who it is (`X-Wahss-Agent`). Only an AGENT in the
// list, so nobody can sign as a person. null: the client decides, as for everybody else.
export const signingAgent = (team: Member[], id: unknown): string | null =>
  team.find(m => m.kind === 'agent' && m.id === id)?.id ?? null;

// The id for what stands on a card or in a request: the id itself or `människa`, in any case, and
// then a name that exactly one has. An id always goes before a name. null when nobody is meant, or
// more than one.
export function assigneeId(team: Member[], value: string): string | null {
  const builtIn = canonicalFieldValue('Assigned', value);
  if (builtIn !== null) return builtIn;
  const id = value.toLowerCase();
  const { ids, names } = lookup(team);
  if (ids.has(id)) return id;
  return names.get(nameKey(value)) ?? null;
}

// The list for a message. There can be a message on every card, so a long one is cut.
const SHOWN = 20;
export const toShow = (team: Member[], show: (m: Member) => string) => [...team.slice(0, SHOWN).map(show), ...(team.length > SHOWN ? [`${team.length - SHOWN} more`] : [])];
export const idsToShow = (team: Member[]) => toShow(team, m => m.id);

export const unknownAssignee = (team: Member[], value: unknown) =>
  `unknown assignee '${value}'. It should be ${orList(idsToShow(team))}. To add somebody: wahss team add person|agent "Name"`;

// Is the name or the id already another one's? With two that answer to the same word, a card could
// go to the wrong one.
export function takenBy(team: Member[], id: string, word: string): Member | undefined {
  const builtIn = canonicalFieldValue('Assigned', cleanName(word));
  return team.find(m => m.id !== id && (m.id === builtIn || m.id === nameKey(word) || (m.name !== null && nameKey(m.name) === nameKey(word))));
}

// Does the word on a card have the form of an id? It can then be the id of somebody who is gone.
export const couldBeId = (word: string) => ID_RE.test(word.toLowerCase());

// ── What `wahss repair` mentions ──

// `- **Agent Codex:** …` and the like. Only a list item with the word and something after it, since
// other text about people and agents is none of our business.
const NEAR_RE = /^\s*[-*+]\s+\*\*\s*(?:person|agent)\s[^:*]*:\*\*/i;

/** Lines that look like the list but are not read, and ids with several lines. */
export function teamProblems(header: string | null): { line: string; lineNo: number; warning: string; }[] {
  if (header === null) return [];
  const lines = header.split('\n');
  const hidden = hiddenLines(lines);
  const read = new Map(teamLines(header).map(r => [r.at, r.member.id]));
  const lastOf = new Map([...read].map(([at, id]) => [id, at]));
  return lines.flatMap((line, at) => {
    const problem = (warning: string) => [{ line, lineNo: at + 1, warning }];
    const id = read.get(at);
    if (id !== undefined) {
      const last = lastOf.get(id) as number;
      return last > at ? problem(`Line ${last + 1} has the same id, "${id}", and is the one that is read. Remove one of them`) : [];
    }
    if (hidden[at] || !NEAR_RE.test(line)) return [];
    const m = LINE_RE.exec(line);
    const why = m ? idError(m[2]) ?? nameError(m[3]) ?? `"${m[2]}" is always ${builtInKind(m[2]) === 'person' ? 'a person' : 'an agent'}` : null;
    return problem(`This line looks like a person or an agent but is not read as one${why ? `: ${why}` : ''}. A line that is read: - **Agent codex:** Codex`);
  });
}
