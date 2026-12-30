// Removes a person or an agent and gives their cards outside Done to somebody else, in every project
// (`DELETE /api/team/:id` with `giveTo`).
//
// The plans are written one at a time, and each only once. There is no way to write all of them or
// none, so a project that cannot be written now is left as it is, and the others go on. Somebody is
// only removed when no project is left: nobody has cards and is gone. The next try takes the rest,
// also after a crash.
//
// `/api/team` is exempt from the check for pauses in index.ts, since the names are in no plan. This
// writes plans, so it checks the pause and the queue of each project itself. A paused project is left
// also when no card is seen: during a commit the file can be an older version, and the queue can have
// a card for the one who is removed.
//
// Everything is synchronous, so no other request can come in between. What other programs save is
// found by `replace`, and by the last reading of the cards.
//
// Nothing is archived here, unlike in the other writes.

import { readTeam } from './team.ts';
import { deleteMember, fail, find, label, plural, reassignOpenCards, whoIs } from './team-ops.ts';
import type { AssignedCard, Left, Moved, TeamOpDone, TeamOpFail } from './team-ops.ts';
import { parsePlan, PlanParseError } from './parser.ts';
import type { Card, Plan } from './parser.ts';
import { ProjectFileError } from './project-file.ts';
import type { ReadVersion } from './project-file.ts';
import { message, textOf } from './messages.ts';
import type { Message } from './messages.ts';

export interface GiveDeps {
  isPaused(project: string): boolean;
  /** Executes what is queued for the project. false: something is still queued. */
  drain(project: string): boolean;
  read(path: string): ReadVersion | null;
  /** Before the write of a project, so that the log has the cards also when the server dies in it. */
  log(line: { project: string; from: string; to: string; cards: string[]; }): void;
  /** Throws when the file is not the one that was read. */
  replace(path: string, text: string, was: ReadVersion): void;
  isLocked(project: string, cardId: string): boolean;
  /** After the write of a project: the history, and what every write notes. */
  written(project: string, path: string, cards: Card[]): void;
  /** Every card with an assignee, read now. */
  cards(): AssignedCard[];
}

const problemOf = (e: unknown): Message | null => (e instanceof ProjectFileError || e instanceof PlanParseError ? e.coded : null);

// The titles of the locked cards. The first ones are enough to find them.
const SHOWN = 5;
const titles = (cards: Card[]) => [...cards.slice(0, SHOWN).map(k => `"${k.title}"`), ...(cards.length > SHOWN ? [`+${cards.length - SHOWN}`] : [])].join(', ');

/** For an error that comes when cards have been moved. */
export const movedText = (moved: Moved) => `Cards that were moved: ${plural(moved.cards)} in ${plural(moved.projects, 'project')}`;

/** The cards that are given away in one project, or why it is left. */
function giveIn(name: string, path: string, from: string, to: string, deps: GiveDeps): { cards: Card[]; } | Left {
  const left = (cards: number | null, why: Message, title?: string): Left => ({ project: name, cards, ...(title === undefined ? {} : { title }), ...why });

  const busy = deps.isPaused(name) ? message('project-paused', { project: name })
    : deps.drain(name) ? null : message('queue-not-saved', { project: name });

  let was: ReadVersion | null, parsed: Plan;
  try {
    was = deps.read(path);
    if (was === null) return left(null, busy ?? message('plan-missing'));
    parsed = parsePlan(was.text);
  } catch (e) {
    return left(null, busy ?? problemOf(e) ?? message('repair-unreadable', { reason: (e as Error).message }));
  }

  const { cards, twice, out } = reassignOpenCards(parsed, from, to);
  if (busy) return left(cards.length, busy);
  if (cards.length === 0) return { cards };
  const locked = cards.filter(k => deps.isLocked(name, k.id));
  if (locked.length) return left(cards.length, message('cards-locked', { cards: titles(locked) }));
  if (twice) return left(cards.length, message('field-twice', { field: 'Assigned', count: twice.count }), twice.title);

  deps.log({ project: name, from, to, cards: cards.map(k => k.id) });
  try { deps.replace(path, out, was); } catch (e) {
    const problem = problemOf(e);
    // A full disk, for example. The other projects go on.
    if (!problem) console.error(`${name}: the cards were not moved:`, e);
    return left(cards.length, problem ?? message('plan-not-saved', { reason: (e as Error).message }));
  }
  // The cards have moved, whatever happens here, and the answer must say so.
  try { deps.written(name, path, cards); } catch (e) { console.error(`${name}: the cards were moved, but something failed after it:`, e); }
  return { cards };
}

/** `who` and `giveTo` are an id or a name. */
export function deleteAndGive(entries: unknown[], who: unknown, giveTo: unknown, projects: { name: string; path: string; }[], deps: GiveDeps): TeamOpFail | TeamOpDone {
  // Everything that can be wrong with the request, before anything is written.
  const team = readTeam(entries);
  const found = find(team, who);
  if (!found.ok) return found;
  const { member } = found;
  if (member.builtIn) return fail(400, `${member.id} is built in and keeps its cards, so giveTo cannot be used. Nothing was saved. Only the name can be deleted`);
  if (typeof giveTo !== 'string' || !giveTo.trim()) return fail(400, `giveTo must be the id or the name of somebody in the list (got ${JSON.stringify(giveTo)}). Nothing was saved`);
  const receiver = find(team, giveTo);
  if (!receiver.ok) return receiver;
  const to = receiver.member.id;
  if (to === member.id) return fail(400, `${textOf('team-give-same')}. Nothing was saved`, 'team-give-same');

  const moved = { cards: 0, projects: 0 };
  const left: Left[] = [];
  for (const { name, path } of projects) {
    const r = giveIn(name, path, member.id, to, deps);
    if ('project' in r) { left.push(r); continue; }
    moved.cards += r.cards.length;
    if (r.cards.length) moved.projects++;
  }
  if (left.length) {
    // Some reasons have the name of the project already.
    const rows = left.map(({ project, title, error, params }) => `\n• ${params?.project === project ? '' : `${project}${title === undefined ? '' : `, "${title}"`}: `}${error}`);
    return {
      ...fail(409, `${label(member)} is still in the list. ${movedText(moved)}. These projects remain, and the same command takes them when it is run again:${rows.join('')}`,
        'team-cards-left', whoIs(member)),
      moved, left,
    };
  }
  // Another program may have saved a card for the one who is removed.
  const r = deleteMember(entries, member.id, deps.cards(), moved.cards ? movedText(moved) : undefined);
  return { ...r, moved };
}
