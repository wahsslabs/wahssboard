// Hints after a successful write, never an error or an exit code of their own: open
// cards that are close to this one, so that the caller can add to one of them
// instead of making a second, and section headings that the write left empty.
//
// The functions take `columns` in the JSON form of the API, so they work on an
// answer as well as on a parsed plan. The CLI and the MCP server compute the related
// cards themselves. The server computes the emptied headings (emptiedField in
// index.ts).

import { sectionCardIds } from './section-move.ts';
import { ID_KEY } from './parser.ts';
import { replaceTags } from './html-sanitize.ts';
import type { Card } from './parser.ts';
export type HintCard = Pick<Card, 'id' | 'title' | 'description' | 'isHeader'>;

// Shorter words say too little to tell cards apart.
const MIN_WORD = 4;
// Inflected forms are caught roughly, by comparing the beginning of the words. A
// longer prefix missed forms, a shorter one joined unrelated words.
const STEM = 6;

// Tuned by hand against real plans.
export const RELATED_MIN_SCORE = 1.4;
export const RELATED_MIN_SHARED = 2;
export const RELATED_MAX = 3;

function stripDiacritics(s: string) {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '');
}

// The server writes `&#35;` and `&#45;` first in a text that would otherwise be read
// as structure (encodeStructuralStart in parser.ts). The archive search reads the
// raw text.
export function decodeEntities(s: string) {
  return s.replace(/&#35;/g, '#').replace(/&#45;/g, '-').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// Code spans that look like a path or a file name. A shared file name is the
// strongest sign that two cards are about the same thing.
function pathTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  const out = [];
  const re = /<code>|`([^`\n]+)`/g;
  const lastClose = text.lastIndexOf('</code>');
  let m;
  while ((m = re.exec(text)) !== null) {
    let inside = m[1];
    if (inside === undefined) {
      if (re.lastIndex > lastClose) continue;
      const end = text.indexOf('</code>', re.lastIndex);
      inside = text.slice(re.lastIndex, end);
      re.lastIndex = end + '</code>'.length;
    }
    const span = decodeEntities(inside).trim().toLowerCase();
    for (const part of span.split(/\s+/)) {
      const p = part.replace(/^[('"]+/, '').replace(/(?<![)'",:;])[)'",:;]+$/, '');
      if (p.includes('/') || /\.[a-z][a-z0-9]{0,4}$/.test(p)) out.push(`path:${p}`);
    }
  }
  return out;
}

// Shared with the text search (bin/lib/search.ts). The tokens below are NOT shared:
// they drop short words, which a search must find.
export function htmlToPlain(text: string): string {
  return decodeEntities(replaceTags(text, ' '));
}
export function foldText(text: string): string {
  return stripDiacritics(text.toLowerCase());
}

function wordTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  const plain = foldText(htmlToPlain(text));
  return plain.split(/[^a-z0-9]+/)
    .filter(w => w.length >= MIN_WORD && !/^\d+$/.test(w))
    .map(w => `w:${w.slice(0, STEM)}`);
}

// The words of the title and the paths in the text. The prose of the text does not
// count: it is long, and shared words there say little.
export function cardTokens(card: { title?: string | null; description?: string | null; }) {
  return new Set([...wordTokens(card.title), ...pathTokens(card.description)]);
}

function openCards(columns: { id: string; cards?: HintCard[]; }[] | null | undefined) {
  const out = [];
  for (const col of columns || []) {
    if (col.id === 'done') continue;
    for (const c of col.cards || []) if (!c.isHeader) out.push({ ...c, columnId: col.id });
  }
  return out;
}

// Open cards (not Done, not headings, not the card itself) that share words or paths
// with `card`. Each shared token is weighted by how rare it is on this board (idf),
// so a word on every other card, such as the name of the project, weighs almost
// nothing without a list of stop words. The weight is divided by the largest possible
// one (log n), so that a token on only one card weighs about 1 whatever the size of
// the board. With plain idf a small board never reached the threshold.
export function relatedCards(columns: { id: string; cards?: HintCard[]; }[] | null | undefined, card: { id?: string; title?: string | null; description?: string | null; }, {
  minScore = RELATED_MIN_SCORE, minShared = RELATED_MIN_SHARED, max = RELATED_MAX,
}: { minScore?: number; minShared?: number; max?: number; } = {}): { id: string; title: string; column: string; score: number; }[] {
  const candidates = openCards(columns).filter(c => c.id !== card.id);
  const query = cardTokens(card);
  if (query.size === 0 || candidates.length === 0) return [];
  const tokenSets = candidates.map(cardTokens);
  const df = new Map();
  for (const set of tokenSets) for (const t of set) df.set(t, (df.get(t) || 0) + 1);
  const n = candidates.length + 1;
  const idf = (t: string) => Math.log(n / (1 + (df.get(t) || 0))) / Math.log(n);
  const hits: { id: string; title: string; column: string; score: number; }[] = [];
  candidates.forEach((c, i) => {
    const shared = [...query].filter(t => tokenSets[i].has(t));
    if (shared.length === 0) return;
    const score = shared.reduce((s, t) => s + idf(t), 0);
    const hasPath = shared.some(t => t.startsWith('path:'));
    if (score >= minScore && (shared.length >= minShared || hasPath)) {
      hits.push({ id: c.id, title: c.title, column: c.columnId, score });
    }
  });
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, max);
}

// A heading has content when there is something in its block besides the heading
// line, that is an HTML comment with notes (text and lists make it a card, see
// bodyRows in parser.ts). Comments count here, unlike in `bodyRows`: `wahss delete`
// removes the whole block, so a heading with notes is not empty.
//
// The Id line is the identity of the heading, not content. If it counted, no heading
// with an id would ever be empty.
const ID_LINE = new RegExp(`^\\s*-\\s+\\*\\*${ID_KEY}:\\*\\*`);
function headerHasContent(card: { raw?: string; }) {
  const lines = String(card.raw || '').split('\n').slice(1);
  return lines.some(l => l.trim() !== '' && !ID_LINE.test(l));
}

// Headings without cards under them and without content of their own. What belongs to
// a section is decided by sectionCardIds, as when a section is moved.
export function emptySections(columns: { id: string; cards: (HintCard & { raw?: string; })[]; }[]): { id: string; title: string; column: string; }[] {
  const out = [];
  for (const col of columns || []) {
    for (const c of col.cards || []) {
      if (!c.isHeader) continue;
      if (sectionCardIds(columns, c.id).size !== 1) continue;
      if (headerHasContent(c)) continue;
      out.push({ id: c.id, title: c.title, column: col.id });
    }
  }
  return out;
}

// Headings that a write left empty. A heading that was empty before, or did not
// exist, is never included, so a heading that is meant to be empty is mentioned once,
// by the write that emptied it.
export function emptiedSections(
  before: Parameters<typeof emptySections>[0],
  after: Parameters<typeof emptySections>[0],
): ReturnType<typeof emptySections> {
  const emptyBefore = new Set(emptySections(before).map(h => h.id));
  const filledBefore = new Set<string>();
  for (const col of before || []) {
    for (const c of col.cards || []) {
      if (c.isHeader && !emptyBefore.has(c.id)) filledBefore.add(c.id);
    }
  }
  return emptySections(after).filter(h => filledBefore.has(h.id));
}
