// The rules for comments, without React (CardComments.tsx draws them).
import { t } from './i18n.ts';
import { editableText } from './safeHtml.ts';
import { agentName } from './agents.ts';
import { ASSIGNED } from './assigned.ts';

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

// `human` is the reader ("You"), agents have their configured name, and an unknown id is
// shown as it is, without an icon.
export function authorOf(names: Record<string, string>, id: string): { icon: string | null; name: string } {
  if (id === 'human') return { icon: 'user', name: t('comments.you') };
  if (id === 'terminal') return { icon: 'terminal', name: agentName(names, id) };
  const known = ASSIGNED.find(a => a.agent === id);
  if (known || (names && names[id])) return { icon: known ? known.icon : null, name: agentName(names, id) };
  return { icon: null, name: id };
}

// The text as it is edited: line breaks as lines, and without other formatting also decoded
// (`a &lt; b` → `a < b`). A text with formatting is edited as HTML.
export function editableComment(html: string): string {
  const lines = html.replace(/<br\s*\/?>/gi, '\n');
  return /<[a-z/]/i.test(lines) ? html : editableText(lines);
}
// The way back: a comment is one line in the file, with <br> for line breaks.
export { oneLine } from './rowEdits.ts';
