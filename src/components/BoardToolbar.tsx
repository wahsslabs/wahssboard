import { useEffect, useRef, useState, type ReactNode } from 'react';
import Icon from './Icon.tsx';
import { EMPTY_FILTERS, isFilterActive, activeFilterCount, type BoardFilters } from '../lib/boardFilter.ts';
import { assignedFilterOptions } from '../lib/assigned.ts';
import { useTeam } from '../lib/useTeam.ts';
import { t, rich } from '../lib/i18n.ts';
import { priorityOptions, typeOptions } from '../lib/fieldLabels.ts';

// Board owns the filters and `writerStatus`. Only whether the filter menu is open belongs
// here.
//
// The form follows the WIDTH and not the kind of pointer: on a narrow screen the search
// field does not fit in the row, so it moves into the filter menu, and the button shows the
// count instead of the pill. The project menu does follow the kind of pointer, on purpose.
//
// A control that hides cards has the accent colour, the pill says how many cards are shown,
// and one click clears everything.
export default function BoardToolbar({
  writerStatus,
  filters, onFiltersChange,
  shownCount, totalCount, assignees,
  onOpenArchive
}: {
  writerStatus: ReactNode;
  filters: BoardFilters; onFiltersChange: (filters: BoardFilters) => void;
  shownCount: number; totalCount: number;
  // The assignees on the cards, also those that are not in the list of the project.
  assignees: Iterable<string | null | undefined>;
  onOpenArchive: () => void;
}) {
  const { searchTerm, priorityFilter, typeFilter, assignedFilter } = filters;
  const setFilter = (key: keyof BoardFilters, value: string) => onFiltersChange({ ...filters, [key]: value });
  const filtering = isFilterActive(filters);
  const menuFilterCount = activeFilterCount(filters);
  // Clears ALL filters. The ✕ in the search field only clears the search.
  const clearAll = () => onFiltersChange(EMPTY_FILTERS);

  const team = useTeam();
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  // The ref is around both the button and the menu, so a click on the button does not count
  // as outside.
  useEffect(() => {
    if (!filterMenuOpen) return;
    function onDoc(e: MouseEvent | TouchEvent) {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target as Node)) {
        setFilterMenuOpen(false);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      setFilterMenuOpen(false);
      filterButtonRef.current?.focus();
    }
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('touchstart', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('touchstart', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [filterMenuOpen]);

  return (
    <div className="surface px-4 py-1 flex items-center gap-3 text-[11px] ink-muted border-b border-soft">
      {writerStatus}
      <div className="flex-1" />
      {/* Only on a wide screen. On a narrow one the Filter button has the same
          numbers. */}
      {filtering && (
        <button
          type="button"
          data-fidelity="filter-pill"
          className="filter-pill hidden sm:inline-flex"
          onClick={clearAll}
          title={t('toolbar.clearAllTitle')}
        >
          <Icon name="filter" size={12} stroke={2} />
          <span>{rich('common.ofTotal', { shown: <strong>{shownCount}</strong>, total: totalCount })}</span>
          <Icon name="x" size={12} stroke={2} className="filter-pill-x" />
        </button>
      )}
      {/* The focus ring is on the wrapper, not on <input>. */}
      <div
        data-fidelity="toolbar-search"
        className={`toolbar-search hidden sm:inline-flex ${searchTerm ? 'is-filtering' : ''}`}
      >
        <Icon name="search" size={13} />
        <input
          type="search"
          value={searchTerm}
          onChange={e => setFilter('searchTerm', e.target.value)}
          placeholder={t('toolbar.searchPlaceholder')}
          className="toolbar-input"
        />
        {searchTerm && (
          <button
            type="button"
            data-fidelity="search-clear"
            className="toolbar-search-clear"
            onClick={() => setFilter('searchTerm', '')}
            title={t('toolbar.clearSearch')}
            aria-label={t('toolbar.clearSearch')}
          >
            <Icon name="x" size={12} />
          </button>
        )}
      </div>
      {/* On a narrow screen the search field is in the menu too. */}
      <div className="relative shrink-0" ref={filterMenuRef}>
        <button
          type="button"
          ref={filterButtonRef}
          data-fidelity="filter-button"
          className={`toolbar-btn${menuFilterCount > 0 ? ' is-filtering' : ''}`}
          onClick={() => setFilterMenuOpen(o => !o)}
          aria-expanded={filterMenuOpen}
          aria-haspopup="true"
          title={t('toolbar.filterTitle')}
        >
          <Icon name="filter" size={13} />
          {t('toolbar.filter')}
          {menuFilterCount > 0 && <span data-fidelity="filter-count" className="hidden sm:inline">· {menuFilterCount}</span>}
          {filtering && <span className="sm:hidden">· {shownCount}/{totalCount}</span>}
        </button>
        {filterMenuOpen && (
          <div data-fidelity="filter-menu" className="toolbar-menu wide">
            <div className="sm:hidden">
              <div className="toolbar-menu-head">{t('filter.searchHead')}</div>
              <div className="toolbar-menu-pad">
                <div className={`toolbar-search full flex ${searchTerm ? 'is-filtering' : ''}`}>
                  <Icon name="search" size={13} />
                  <input
                    type="search"
                    value={searchTerm}
                    onChange={e => setFilter('searchTerm', e.target.value)}
                    placeholder={t('filter.searchPlaceholder')}
                    className="toolbar-input"
                  />
                </div>
              </div>
            </div>
            {/* The line is only needed when the search field is above it. */}
            <div className="toolbar-menu-head max-sm:border-t max-sm:border-(--border) max-sm:mt-1 max-sm:pt-2">{t('filter.head')}</div>
            <div className="toolbar-menu-pad row">
              <select
                value={priorityFilter}
                onChange={e => setFilter('priorityFilter', e.target.value)}
                className={`toolbar-select full${priorityFilter ? ' is-filtering' : ''}`}
                aria-label={t('filter.priorityLabel')}
              >
                <option value="">{t('filter.priorityAll')}</option>
                {priorityOptions().map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <select
                value={typeFilter}
                onChange={e => setFilter('typeFilter', e.target.value)}
                className={`toolbar-select full${typeFilter ? ' is-filtering' : ''}`}
                aria-label={t('filter.typeLabel')}
              >
                <option value="">{t('filter.typeAll')}</option>
                {typeOptions().map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            <div className="toolbar-menu-pad row">
              <select
                data-fidelity="filter-assigned"
                value={assignedFilter}
                onChange={e => setFilter('assignedFilter', e.target.value)}
                className={`toolbar-select full${assignedFilter ? ' is-filtering' : ''}`}
                aria-label={t('filter.assignedLabel')}
              >
                {assignedFilterOptions(team, assignees, assignedFilter).map(o => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>
            {filtering && (
              <div className="toolbar-menu-pad">
                <button
                  type="button"
                  data-fidelity="filter-clear"
                  className="toolbar-clear"
                  onClick={() => { clearAll(); setFilterMenuOpen(false); }}
                >
                  {t('filter.clear', { shown: shownCount, total: totalCount })}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      <button
        type="button"
        data-fidelity="archive-open"
        onClick={() => onOpenArchive()}
        className="toolbar-btn"
        title={t('toolbar.archiveTitle')}
      >
        <Icon name="archive" size={13} />
        {t('toolbar.archive')}
      </button>
    </div>
  );
}
