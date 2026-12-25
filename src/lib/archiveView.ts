// Search and paging for ArchiveView. It has no DOM, so that it can be tested in Node; the
// function that strips HTML needs one and is passed in as `strip`.

// Searches the title and the WHOLE text, also the lines that the view hides.
export interface ArchiveMonth { cards: { title?: string; body?: string; [k: string]: any }[]; [k: string]: any }

export function filterArchive(months: ArchiveMonth[], term: string | null | undefined, strip: (html: string | undefined) => string): ArchiveMonth[] {
  const t = (term || '').trim().toLowerCase();
  if (!t) return months;
  return months
    .map(m => ({
      ...m,
      cards: m.cards.filter(c =>
        (c.title || '').toLowerCase().includes(t) ||
        strip(c.body).toLowerCase().includes(t)
      )
    }))
    .filter(m => m.cards.length > 0);
}

// Shows at most `limit` cards. During a search ALL hits are shown: paging must never hide
// one behind "Show more".
export function paginateArchive(filtered: ArchiveMonth[], limit: number, hasSearch: boolean): ArchiveMonth[] {
  let budget = hasSearch ? Infinity : limit;
  const visible: ArchiveMonth[] = [];
  for (const m of filtered) {
    if (budget <= 0) break;
    const cards = m.cards.slice(0, budget);
    budget -= cards.length;
    visible.push({ ...m, cards });
  }
  return visible;
}
