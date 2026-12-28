// The rules for comments, without React (CardComments.tsx draws them).
import { t } from './i18n.ts';
import { editableText } from './safeHtml.ts';
import { agentName, knownMember, nameOf, type Team } from './team.ts';

export type Comment = { key: string; at: string; author: string; text: string; edited?: { at: string; author: string } | null; pending?: boolean };

// How many are shown before "Show N older": the buttons at the bottom of the panel should
// be near on a card with many comments too.
export const NEWEST = 5;

// The time as it is on the line, without seconds and zone, which another tool may have
// written. The format has no zone, so nothing is converted.
export function shortTime(at: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(at || '');
  return m ? `${m[1]} ${m[2]}` : (at || '');
}

// `human` without a name is the reader ("You"), as long as the project has one person. An unknown
// id is shown as it is, without an icon.
export function authorOf(team: Team, id: string): { icon: string | null; name: string } {
  const member = knownMember(team, id);
  if (member?.id === 'human' && !member.name && [...team.values()].filter(m => m.kind === 'person').length === 1) return { icon: member.icon, name: t('comments.you') };
  if (member) return { icon: member.icon, name: nameOf(member) };
  if (id === 'terminal') return { icon: 'terminal', name: agentName(team, id) };
  return { icon: null, name: id === 'cowork' ? agentName(team, id) : id };
}

// The text as it is edited: line breaks as lines, and without other formatting also decoded
// (`a &lt; b` → `a < b`). A text with formatting is edited as HTML.
export function editableComment(html: string): string {
  const lines = html.replace(/<br\s*\/?>/gi, '\n');
  return /<[a-z/]/i.test(lines) ? html : editableText(lines);
}
// The way back: a comment is one line in the file, with <br> for line breaks.
export { oneLine } from './rowEdits.ts';
