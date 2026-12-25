// Search in the cards of several projects, for `wahss search` and wahssboard_search_cards.
//
// A card matches when it has all the words. Parts of words count; case and accents do not.
// The text is normalized as in server/board-hints.ts, but not split into words as there:
// that drops short ones, like "MCP".
//
// The archive is split into cards as parseArchiveHeadings in server/board-rules.ts does, and
// a test compares the two.

import { htmlToPlain, foldText, decodeEntities } from '../../server/board-hints.ts';
import { ID_KEY } from '../../server/parser.ts';

export const SEARCH_MAX_HITS = 50;
export const ARCHIVE_COLUMN = 'archive';

export type SearchCard = { id?: string; title?: string | null; description?: string | null; isHeader?: boolean; checklist?: { text: string; row: number | null; }[]; comments?: { text: string; }[]; };
export type SearchSource = {
  project: string;
  columns?: { id: string; cards?: SearchCard[]; }[] | null;
  archiveMd?: string | null;
};
export type SearchHit = {
  project: string;
  column: string;
  id?: string;
  title: string;
  isHeader: boolean;
  in: 'title' | 'body';
  snippet?: string;
  section?: string;
};

// The group in the middle changes nothing in what matches. It stops a long run of spaces from
// being tried at every length when the rest does not match.
const SECTION_RE = /^##\s+(?:(?!\s)|(?=.$))(.+)$/;
const CARD_RE = /^#{3,4}\s+(?:(?!\s)|(?=.$))(.+)$/;
// Cards archived by older versions have no id.
const ID_RE = new RegExp(`^\\s*-\\s+\\*\\*${ID_KEY}:\\*\\*\\s*(\\S+)`);

// Lines before the first card belong to none.
export function archiveCards(md: string | null | undefined): { title: string; section?: string; body: string; id?: string; }[] {
  const out: { title: string; section?: string; body: string[]; }[] = [];
  let section: string | undefined;
  let current: { title: string; section?: string; body: string[]; } | null = null;
  for (const line of (md || '').split(/\r?\n/)) {
    const sec = line.match(SECTION_RE);
    if (sec) { section = sec[1].trim(); current = null; continue; }
    const card = line.match(CARD_RE);
    if (card) { current = { title: card[1].trim(), section, body: [] }; out.push(current); continue; }
    if (current) current.body.push(line);
  }
  return out.map(c => {
    const id = c.body.map(l => l.match(ID_RE)?.[1]).find(Boolean);
    return { title: c.title, section: c.section, body: c.body.filter(l => !ID_RE.test(l)).join('\n'), ...(id ? { id } : {}) };
  });
}

export function queryWords(query: string): string[] {
  return foldText(String(query)).split(/\s+/).filter(Boolean);
}

// Normalizing can change the length (a ligature becomes two characters). The map leads
// back, so that the snippet is cut from the readable text.
function foldWithMap(plain: string): { folded: string; map: number[]; } {
  let folded = '';
  const map: number[] = [];
  for (let i = 0; i < plain.length; i++) {
    const f = foldText(plain[i]);
    for (let j = 0; j < f.length; j++) map.push(i);
    folded += f;
  }
  return { folded, map };
}

const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 80;
function snippetAt(plain: string, start: number): string {
  const from = Math.max(0, start - SNIPPET_BEFORE);
  const to = Math.min(plain.length, start + SNIPPET_AFTER);
  const text = plain.slice(from, to).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${text}${to < plain.length ? '…' : ''}`;
}

function matchCard(words: string[], title: string, body: string): { in: 'title' | 'body'; snippet?: string; } | null {
  // A title is plain text: a tag in it is something written about, and can be searched for.
  // The body is HTML.
  const titleFolded = foldText(decodeEntities(title));
  const bodyPlain = htmlToPlain(body);
  const { folded: bodyFolded, map } = foldWithMap(bodyPlain);
  if (!words.every(w => titleFolded.includes(w) || bodyFolded.includes(w))) return null;
  if (words.every(w => titleFolded.includes(w))) return { in: 'title' };
  const first = words.map(w => bodyFolded.indexOf(w)).filter(i => i >= 0).sort((a, b) => a - b)[0];
  return { in: 'body', snippet: snippetAt(bodyPlain, map[first]) };
}

// On a card with Markdown (`row`) the checklist is already in the text. On the others it is
// only in `checklist`.
function cardBody(card: SearchCard): string {
  return [card.description || '', ...(card.checklist || []).filter(i => i.row === null).map(i => i.text), ...(card.comments || []).map(c => c.text)].join('<br>');
}

// Matches in titles first. `total` is before the limit.
export function searchCards(sources: SearchSource[], query: string, { max = SEARCH_MAX_HITS }: { max?: number; } = {}): { hits: SearchHit[]; total: number; truncated: boolean; } {
  const words = queryWords(query);
  if (words.length === 0) throw new Error('nothing to search for. Give at least one word');
  const titleHits: SearchHit[] = [];
  const bodyHits: SearchHit[] = [];
  const add = (hit: SearchHit) => (hit.in === 'title' ? titleHits : bodyHits).push(hit);
  for (const src of sources) {
    for (const col of src.columns || []) {
      for (const card of col.cards || []) {
        const m = matchCard(words, card.title || '', cardBody(card));
        if (!m) continue;
        add({ project: src.project, column: col.id, id: card.id, title: card.title || '', isHeader: card.isHeader === true, ...m });
      }
    }
    for (const card of archiveCards(src.archiveMd)) {
      const m = matchCard(words, card.title, card.body);
      if (!m) continue;
      add({ project: src.project, column: ARCHIVE_COLUMN, ...(card.id ? { id: card.id } : {}), title: card.title, isHeader: false, ...m, ...(card.section ? { section: card.section } : {}) });
    }
  }
  const all = [...titleHits, ...bodyHits];
  return { hits: all.slice(0, max), total: all.length, truncated: all.length > max };
}
