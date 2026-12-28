import { useEffect, useRef, useState } from 'react';
import { getArchive } from '../lib/api.ts';
import { filterArchive, paginateArchive } from '../lib/archiveView.ts';
import Icon from './Icon.tsx';
import Sheet from './Sheet.tsx';
import { t, rich } from '../lib/i18n.ts';
import { plainText, safeHtml } from '../lib/safeHtml.ts';
import { linksToText } from '../../server/html-sanitize.ts';

// Reads the archive for the view. server/parser.ts cannot be used: it looks for columns, and
// in the archive a `##` line is a month. The file may have been written by anybody, see
// lib/safeHtml.ts.
type ArchiveCard = { title: string; body: string };
type ArchiveMonthEntry = { heading: string; cards: ArchiveCard[] };

function parseArchive(raw: string): ArchiveMonthEntry[] {
  if (!raw) return [];
  const lines = raw.split('\n');
  const months: ArchiveMonthEntry[] = [];
  let curMonth: ArchiveMonthEntry | null = null;
  let curCard: ArchiveCard | null = null;
  function flushCard() {
    if (curCard && curMonth) curMonth.cards.push(curCard);
    curCard = null;
  }
  for (const line of lines) {
    const m = line.match(/^##\s+(\d{4}-\d{2})\s*$/);
    if (m) {
      flushCard();
      curMonth = { heading: m[1], cards: [] };
      months.push(curMonth);
      continue;
    }
    const c = line.match(/^###\s+(.*)$/);
    if (c) {
      flushCard();
      curCard = { title: c[1].trim(), body: '' };
      continue;
    }
    // The Id line only identifies the card and would be noise here and in the search.
    if (curCard && !/^\s*-\s+\*\*Id:\*\*/.test(line)) curCard.body += line + '\n';
  }
  flushCard();
  return months;
}

// The list and the search use plain text, the dialog shows HTML. Both go through
// lib/safeHtml.ts.
function archiveStripHtml(html: string | undefined) {
  if (!html) return '';
  return plainText(html.replace(/<(br|\/p|\/li|\/h\d|hr)\b[^>]*>/gi, ' ')).replace(/\s+/g, ' ').trim();
}

// Long texts are cut in the list, also during a search. The dialog has the whole text.
const isLong = (body: string | undefined) => archiveStripHtml(body).length > 120;

const PAGE = 20;

export default function ArchiveView({ projectName, onClose }: { projectName: string; onClose: () => void }) {
  const [raw, setRaw] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  // The card and its month.
  const [openCard, setOpenCard] = useState<{ title?: string; body?: string; month: string } | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const asideRef = useRef<HTMLElement>(null);

  useEffect(() => {
    let active = true;
    getArchive(projectName)
      .then(text => { if (active) setRaw(text); })
      .catch(e => { if (active) setError(e.message || t('error.archiveRead')); });
    return () => { active = false; };
  }, [projectName]);

  // Esc closes the dialog first, then the archive.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (openCard) setOpenCard(null);
      else onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, openCard]);

  const months = parseArchive(raw || '');
  const term = search.trim().toLowerCase();
  // Searches the WHOLE text, also the lines that are cut.
  const filtered = filterArchive(months, term, archiveStripHtml);
  const totalCards = months.reduce((s, m) => s + m.cards.length, 0);
  const filteredCount = filtered.reduce((s, m) => s + m.cards.length, 0);

  // A search shows ALL hits, without paging.
  const showAll = !!term;
  const visible = paginateArchive(filtered, limit, showAll);
  const shownCount = visible.reduce((s, m) => s + m.cards.length, 0);
  const remaining = filteredCount - shownCount;

  return (
    <>
      <div
        className="fixed inset-0 sm:top-[var(--chrome-bottom,0px)] bg-[rgba(0,0,0,0.3)] dark:bg-[rgba(0,0,0,0.5)] z-40"
        onClick={onClose}
      />
      <aside
        ref={asideRef}
        data-fidelity="archive-panel"
        className="fixed surface shadow-2xl flex flex-col overflow-x-hidden
                   inset-0 z-80 border-t border-soft
                   sm:inset-auto sm:top-[var(--chrome-bottom,0px)] sm:right-0 sm:bottom-0 sm:left-auto sm:w-[500px] sm:z-50 sm:border-l"
        onClick={e => e.stopPropagation()}
      >
        <header
          className="flex items-center justify-between px-4 py-3 border-b border-soft shrink-0"
          style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <h2 data-fidelity="archive-title" className="text-[15px] font-semibold truncate flex items-center gap-2">
              <Icon name="archive" size={16} />
              <span className="truncate">{t('archive.title', { project: projectName })}</span>
            </h2>
            {raw && (
              <span className="text-[10px] ink-muted uppercase tracking-wider px-1.5 py-0.5 surface-2 rounded-sm">
                {term ? `${filteredCount}/${totalCards}` : `${totalCards}`}
              </span>
            )}
          </div>
          <button
            onClick={onClose}
            className="ink-muted hover:opacity-70 p-1 flex items-center justify-center"
            aria-label={t('common.close')}
          >
            <Icon name="x" size={18} />
          </button>
        </header>
        <div className="px-4 py-2 border-b border-soft shrink-0">
          <div className="relative">
            <Icon name="search" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 ink-muted pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={e => { setSearch(e.target.value); setLimit(PAGE); }}
              placeholder={t('archive.searchPlaceholder')}
              className="w-full pl-9 pr-3 py-2 surface-2 border border-soft rounded-sm text-base"
              autoFocus
            />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto overflow-x-hidden px-4 pb-4 min-h-0">
          {error && (
            <div className="text-xs text-red-600 dark:text-red-400 italic">{error}</div>
          )}
          {!raw && !error && (
            <div className="text-sm ink-muted italic">{t('common.loading')}</div>
          )}
          {raw && filtered.length === 0 && (
            <div data-fidelity="archive-empty" className="text-sm ink-muted italic">
              {term ? t('archive.noMatches') : t('archive.empty')}
            </div>
          )}
          {visible.map(m => (
            <section key={m.heading} className="mb-4">
              {/* The background covers the whole width, otherwise cards are seen
                  beside the heading while scrolling. */}
              <h3 data-fidelity="archive-month" className="text-[11px] ink-muted uppercase tracking-wider font-semibold mb-2 sticky top-0 surface py-2 -mx-4 px-4 z-10">
                {m.heading}
              </h3>
              <div className="space-y-2">
                {m.cards.map((c, i) => {
                  const long = isLong(c.body);
                  const preview = archiveStripHtml(c.body);
                  return (
                    <article
                      key={i}
                      data-fidelity="archive-card"
                      // Every card can be opened, not only the long ones.
                      role="button"
                      tabIndex={0}
                      onClick={() => setOpenCard({ ...c, month: m.heading })}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setOpenCard({ ...c, month: m.heading });
                        }
                      }}
                      className="surface-2 border border-soft rounded-md p-3 min-w-0 overflow-hidden cursor-pointer hover:border-(--border-strong) focus-visible:outline-2 focus-visible:outline-(--accent)"
                    >
                      <h4 data-fidelity="archive-card-title" className="text-[13px] font-medium mb-1.5 wrap-break-word">{c.title}</h4>
                      {/* Long words are broken, so that they do not give a horizontal
                          scroll bar. */}
                      <p
                        data-fidelity="archive-preview"
                        className={`text-xs ink-muted leading-relaxed${long ? ' line-clamp-2' : ''}`}
                        style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
                      >
                        {preview}
                      </p>
                      {long && (
                        <button
                          type="button"
                          data-fidelity="archive-more"
                          onClick={(e) => { e.stopPropagation(); setOpenCard({ ...c, month: m.heading }); }}
                          className="mt-1.5 text-xs font-medium text-(--accent-strong) hover:underline"
                        >
                          {t('archive.showFull')}
                        </button>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
          {remaining > 0 && (
            <div data-fidelity="archive-foot" className="flex items-center gap-3 pt-2 text-xs ink-muted">
              <button
                type="button"
                data-fidelity="archive-foot-btn"
                onClick={() => setLimit(l => l + PAGE)}
                className="text-xs text-(--ink) px-2.5 py-1 surface-2 border border-soft rounded-sm hover:opacity-80"
              >
                {t('archive.showMore')}
              </button>
              <span className="text-xs ink-muted">{rich('common.ofTotal', { shown: shownCount, total: filteredCount })}</span>
            </div>
          )}
        </div>
      </aside>

      {/* A link becomes text with its address after it, because the format has no tag
          for links. */}
      {openCard && (
        <Sheet
          label={openCard.title!}
          maxWidth={560}
          onClose={() => setOpenCard(null)}
          overlayFidelity="archive-overlay"
          fidelity="archive-dialog"
        >
            <div className="flex items-start justify-between gap-2 px-4 py-3 border-b border-soft shrink-0">
              <div className="min-w-0">
                <span data-fidelity="archive-dialog-title" className="block text-[14px] font-semibold wrap-break-word">{openCard.title}</span>
                <span data-fidelity="archive-dialog-month" className="block text-[11px] font-medium ink-muted mt-0.5">{openCard.month}</span>
              </div>
              <button
                type="button"
                onClick={() => setOpenCard(null)}
                className="p-1 -mr-1 ink-muted hover:opacity-70 flex items-center justify-center shrink-0"
                aria-label={t('common.close')}
              >
                <Icon name="x" size={18} />
              </button>
            </div>
            <div
              data-fidelity="html-render"
              className="html-render flex-1 overflow-y-auto px-4 py-3 min-h-0"
              dangerouslySetInnerHTML={{ __html: safeHtml(linksToText(openCard.body || '')).replace(/\n/g, '<br>') }}
            />
        </Sheet>
      )}
    </>
  );
}
