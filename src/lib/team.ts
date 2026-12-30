// The people and agents, for everything on the board that names somebody: the
// Assigned lists, the front of a card, the comments, the banners and "edited by …".
//
// `team` in GET /api/board has the ids and the names (server/team.ts reads them from config.json).
// Here they get an icon, and the built-in ones without a name their usual label. A Map and not an
// object: a file can have any word as an assignee or an author, also `constructor`.
//
// `chat` and `design` were built in before. Cards and comments can still have them, and show their
// usual name and icon also when nobody has added them (`knownMember`).
//
// The server only knows `me`, `code` (an agent that writes through the server) and `unknown` as
// the last writer, so a write from Chat or Codex shows the name of code.
//
// No React here. The context that carries the team is in lib/useTeam.ts.
import type { Member } from '../../server/team.ts';
import { t, tn, getLanguage } from './i18n.ts';
import { serverError } from './serverText.ts';

export type TeamMember = { id: string; kind: Member['kind']; name: string | null; icon: string; builtIn: boolean };
export type Team = ReadonlyMap<string, TeamMember>;

// `writer` in the board response. Anything but the two known values names nobody.
export type LastWriter = 'me' | 'code' | 'unknown';
export function lastWriterOf(writer: unknown): LastWriter {
  return writer === 'me' || writer === 'code' ? writer : 'unknown';
}

const BUILT_IN: readonly Omit<TeamMember, 'name' | 'builtIn'>[] = [
  { id: 'human', kind: 'person', icon: 'user' },
  { id: 'code', kind: 'agent', icon: 'bot' },
];
export const BUILT_IN_IDS = BUILT_IN.map(m => m.id);
const ICON = { person: 'user', agent: 'bot' };
const AGENT_ICON = new Map([['chat', 'message-circle'], ['design', 'palette']]);

/** People first, then agents, each in the order of the server. An older server sends no list. */
export function readTeam(raw: unknown): Team {
  const team = new Map<string, TeamMember>(BUILT_IN.map(m => [m.id, { ...m, name: null, builtIn: true }]));
  for (const m of Array.isArray(raw) ? raw as Partial<Member>[] : []) {
    if (!m || typeof m.id !== 'string' || !m.id || typeof m.name !== 'string' || !m.name) continue;
    const known = team.get(m.id);
    if (known) team.set(m.id, { ...known, name: m.name });
    else if (m.kind === 'person' || m.kind === 'agent') team.set(m.id, { id: m.id, kind: m.kind, name: m.name, icon: (m.kind === 'agent' && AGENT_ICON.get(m.id)) || ICON[m.kind], builtIn: false });
  }
  const all = [...team.values()];
  return new Map([...all.filter(m => m.kind === 'person'), ...all.filter(m => m.kind === 'agent')].map(m => [m.id, m]));
}
export const NO_NAMES = readTeam(null);

// The usual names of the agents, the same in every language.
const USUAL = new Map([['code', 'Code'], ['chat', 'Chat'], ['cowork', 'Cowork'], ['design', 'Design']]);

/** The one with this id: from the list, or `chat` or `design` when they are not in it. */
export function knownMember(team: Team, id: string): TeamMember | undefined {
  const icon = AGENT_ICON.get(id);
  return team.get(id) ?? (icon ? { id, kind: 'agent', name: null, icon, builtIn: false } : undefined);
}

/** What somebody without a name of their own is called. */
export const usualName = (id: string) => (id === 'human' ? t('assigned.human') : USUAL.get(id) ?? id);
export const nameOf = (m: TeamMember) => m.name ?? usualName(m.id);

/** The name of the agent that wrote. An id that is not an agent's gives "an agent".
    `capital` is for a sentence that starts with the name. */
export function agentName(team: Team, id: string | null | undefined, { capital = false }: { capital?: boolean; } = {}) {
  const member = team.get(id ?? '');
  const name = member?.kind === 'agent' ? nameOf(member)
    // `terminal` is a person who uses `wahss`, not an agent with a name.
    : id === 'terminal' ? t('agent.terminal') : USUAL.get(id ?? '');
  if (name) return capital ? name.charAt(0).toUpperCase() + name.slice(1) : name;
  return capital ? t('agent.unknownCapital') : t('agent.unknown');
}

// "Code's version". Swedish adds an s, but not after s, x or z. In the other languages the
// owner is not an ending on the name, so the sentence there has the name as it is
// (src/i18n/_context.json says so to the translator).
export function genitive(name: string) {
  if (getLanguage() === 'en') return `${name}’s`;
  if (getLanguage() === 'sv') return /[sxz]$/i.test(name) ? name : `${name}s`;
  return name;
}

/** A change of the list: `POST`, `PATCH` and `DELETE /api/team`. */
export type TeamOp =
  | { action: 'add'; kind: Member['kind']; name: string; id?: string }
  | { action: 'rename'; member: TeamMember; name: string }
  // `giveTo`: the id of the one who gets the cards outside Done.
  | { action: 'delete'; member: TeamMember; giveTo?: string };

/** How many cards somebody has outside Done, and in how many projects. */
export type OpenCards = { cards: number; projects: number };

/** The numbers in the answer of `GET /api/team`. null when it does not have them: an older server, and
    then the cards cannot be given away either. */
export function openCardsOf(list: unknown, id: string): OpenCards | null {
  const m = Array.isArray(list) ? list.find(x => x?.id === id) : null;
  return typeof m?.cards === 'number' && typeof m.projects === 'number' ? { cards: m.cards, projects: m.projects } : null;
}

/** What a changed name means. null: nothing. An empty name on a built-in one takes its name away, so
    that it has its usual name again. */
export function renameOp(member: TeamMember, text: string): TeamOp | null {
  const name = text.trim();
  if (name === (member.name ?? '')) return null;
  return !name && member.builtIn ? { action: 'delete', member } : { action: 'rename', member, name };
}

/** Why the change was refused, as a sentence. The server's texts start in lower case and have no
    full stop. `gives`: cards were on their way to somebody else, and may have been moved. */
export function teamErrorText(err: { status?: number; body?: any; message?: string }, team: Team, gives = false): string {
  if (err.status === undefined) return t(gives ? 'team.noAnswer' : 'columnForm.noServer');
  const params = err.body?.params;
  // The server has only the id of a built-in one without a name.
  const member = knownMember(team, params?.id ?? '');
  const text = serverError(member && params.who === params.id ? { ...err.body, params: { ...params, who: nameOf(member) } } : err.body);
  if (typeof err.body?.code !== 'string' || !text) return t('error.withContext', { context: t('columnForm.failed'), message: text || err.message || String(err.status) });
  // Cards that were given away before the error came. The text of the server, above, says it itself.
  const cards = err.body.moved?.cards;
  const moved = cards ? ` ${tn('team.moved', cards)}` : '';
  const sentence = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  if (err.body.code !== 'team-cards-left') return `${sentence}.${moved}`;
  // One line for each project, with the card when one of them is in the way. Some reasons have the
  // name of the project already.
  const rows = (Array.isArray(err.body.left) ? err.body.left : []).map((l: any) => l.params?.project === l.project ? `• ${serverError(l)}` :
    t('team.leftRow', { project: l.title === undefined ? l.project : `${l.project} – ${l.title}`, reason: serverError(l) }));
  return [sentence, ...rows].join('\n');
}
