// A column as a list, one row per card, so that more of a long column is seen at once.
// Cards are sorted by dragging, but not dragged to other columns. Headings and new cards
// work as in the ordinary view.

import { useEffect, useState, useRef, type RefObject } from 'react';
import { SortableContext, useSortable, verticalListSortingStrategy, type SortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import ChecklistCount from './ChecklistCount.tsx';
import CommentCount from './CommentCount.tsx';
import Icon from './Icon.tsx';
import MoveMenu from './MoveMenu.tsx';
import { sectionSlotLabel } from '../lib/sectionMoveLayout.ts';
import HeaderDeleteDialog from './HeaderDeleteDialog.tsx';
import { dateLabel } from './Card.tsx';
import type { HeaderUpdate, HeaderDelete, HeadingAbove, MoveSection, SectionMoveLayout } from './Card.tsx';
import type { BoardColumn, CreateCard, CreateHeader } from './Column.tsx';
import { t, tn } from '../lib/i18n.ts';
import { typeLabel } from '../lib/fieldLabels.ts';
import { valueDotColor } from '../lib/valueColors.ts';

function stripHtml(html: string | undefined) {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<hr\s*\/?>/gi, ' · ')
    .replace(/<\/?(li|p|div)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

// The buttons are to the left, always in the same place.
function ListInsertSlot({ position, onCreateCard, onCreateHeader, isCreatingHere, markerRef }: {
  position: number; onCreateCard: (position: number) => void;
  onCreateHeader: (title: string, position: number) => Promise<unknown> | void;
  isCreatingHere: boolean; markerRef: RefObject<HTMLDivElement | null> | null;
}) {
  const [mode, setMode] = useState('collapsed');
  const [headerDraft, setHeaderDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (mode === 'header-input') inputRef.current?.focus();
  }, [mode]);
  // The form for a new card is open for this place: show where the card will be.
  if (isCreatingHere) {
    return (
      <div
        ref={markerRef}
        className="mx-2 my-1 border-2 border-dashed border-neutral-400 dark:border-neutral-600 rounded-md h-10"
        aria-label={t('insert.placeholder')}
      />
    );
  }
  if (mode === 'header-input') {
    const commit = () => {
      const title = headerDraft.trim();
      setMode('collapsed');
      setHeaderDraft('');
      if (title) Promise.resolve(onCreateHeader(title, position)).catch(() => {});
    };
    return (
      <div className="px-3 py-1 border-b border-soft surface-subtle">
        <input
          ref={inputRef}
          type="text"
          value={headerDraft}
          onChange={e => setHeaderDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={e => {
            if (e.key === 'Escape') { e.preventDefault(); setMode('collapsed'); setHeaderDraft(''); }
            if (e.key === 'Enter') { e.preventDefault(); commit(); }
          }}
          placeholder={t('section.inputPlaceholder')}
          className="w-full text-[11px] font-semibold uppercase tracking-wider surface border border-soft rounded-sm px-2 py-1 outline-hidden focus:ring-2 focus:ring-blue-400/40"
        />
      </div>
    );
  }
  // Only shown on hover, and on purpose hidden on touch screens: the strip is too thin for
  // a finger. The button in the column heading does the same.
  return (
    <div className="group relative h-2 flex items-center pl-4 z-10 -my-1">
      <div className="opacity-0 group-hover:opacity-100 transition-opacity flex gap-1 absolute surface border border-soft rounded-md px-1 py-0.5 shadow-xs">
        <button
          type="button"
          onClick={() => onCreateCard(position)}
          className="text-[10px] font-medium px-1.5 py-0.5 rounded-sm hover:bg-(--surface-2) inline-flex items-center gap-1 ink-muted"
          title={t('list.addCardHere')}
        >
          <Icon name="card-plus" size={12} /> {t('list.card')}
        </button>
        <button
          type="button"
          onClick={() => setMode('header-input')}
          className="text-[10px] font-medium px-1.5 py-0.5 rounded-sm hover:bg-(--surface-2) inline-flex items-center gap-1 ink-muted"
          title={t('list.addHeaderHere')}
        >
          <Icon name="heading-plus" size={12} /> {t('list.header')}
        </button>
      </div>
    </div>
  );
}

// `card` is a card from GET /api/board.
function ListRow({ card, columnId, onSelectCard, onHeaderUpdate, onHeaderDelete, onMoveSection, getSectionMoveLayout, getHeadingAbove, sectionCardCount, dragDisabled = false }: {
  card: any; columnId: string; onSelectCard: (cardId: string) => void;
  onHeaderUpdate?: HeaderUpdate; onHeaderDelete?: HeaderDelete;
  onMoveSection?: MoveSection; getSectionMoveLayout?: SectionMoveLayout; getHeadingAbove?: HeadingAbove;
  sectionCardCount: number; dragDisabled?: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, isSorting } =
    useSortable({ id: card.id, disabled: dragDisabled });
  // Only asked when there are cards under the heading.
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A dragged row is hidden but keeps its room, so that the other rows move around it. A
  // dragged HEADING is the placeholder of its section and is shown.
  const hidden = isDragging && !card.isHeader;
  const style: import('react').CSSProperties = {
    transform: isDragging ? undefined : CSS.Translate.toString(transform),
    transition: isSorting ? transition : 'none',
    opacity: hidden ? 0 : 1,
    visibility: hidden ? 'hidden' : 'visible',
  };
  const [isEditingHeader, setIsEditingHeader] = useState(false);
  const [editHeaderTitle, setEditHeaderTitle] = useState(card?.title || '');
  const [sectionMenuOpen, setSectionMenuOpen] = useState(false);
  // The menu is placed at the button.
  const moveButtonRef = useRef<HTMLButtonElement>(null);

  if (card.isHeader) {
    function commitHeaderEdit() {
      const next = editHeaderTitle.trim();
      if (next && next !== card.title && onHeaderUpdate) {
        Promise.resolve(onHeaderUpdate(card.id, next)).catch(() => {});
      }
      setIsEditingHeader(false);
    }
    function cancelHeaderEdit() {
      setEditHeaderTitle(card.title || '');
      setIsEditingHeader(false);
    }
    if (isEditingHeader) {
      return (
        <div ref={setNodeRef} style={style} className="px-3 py-2 border-b border-soft surface-subtle">
          <input
            autoFocus
            value={editHeaderTitle}
            onChange={e => setEditHeaderTitle(e.target.value)}
            onBlur={commitHeaderEdit}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); commitHeaderEdit(); }
              if (e.key === 'Escape') { e.preventDefault(); cancelHeaderEdit(); }
            }}
            className="w-full px-2 py-1 text-[11px] font-semibold uppercase tracking-wider surface border border-soft rounded-sm outline-hidden focus:ring-2 focus:ring-blue-400/40"
          />
        </div>
      );
    }
    return (
      <div
        ref={setNodeRef}
        style={style}
        data-section-count={isDragging && sectionCardCount > 0 ? sectionCardCount : undefined}
        className={`relative group flex items-center border-b border-soft surface-subtle hover:bg-(--accent)/5 transition-colors ${isDragging ? 'section-pile-placeholder section-pile--row' : ''}`}
      >
        <button
          type="button"
          {...attributes}
          {...listeners}
          data-heading-row={card.id}
          onClick={() => onSelectCard(card.id)}
          className="flex-1 min-w-0 text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider ink-muted truncate cursor-grab active:cursor-grabbing pr-24"
          title={t('section.listRowTitle', { title: card.title })}
        >
          {card.title}
          {isDragging && sectionCardCount > 0 && <span className="section-pile-chip">{tn('board.pile', sectionCardCount)}</span>}
        </button>
        {/* Rename, move and delete are shown on hover. On a touch screen there is no
            other way to them in the list view, so there they are always shown.
            
            BOTH conditions are needed: Tailwind's hover variants apply for `(hover:
            hover) and (pointer: fine)`, and a laptop with a touch screen can have
            `hover: hover` with `pointer: coarse`. With only one of them the buttons
            could not be reached there. */}
        <div className={`absolute right-2 top-1/2 -translate-y-1/2 flex gap-0.5 group-hover:opacity-100 [@media(hover:none)]:opacity-100 pointer-coarse:opacity-100 transition-opacity backdrop-blur-xs rounded-sm ${sectionMenuOpen ? 'opacity-100' : 'opacity-0'}`}>
          {onHeaderUpdate && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditHeaderTitle(card.title || '');
                setIsEditingHeader(true);
              }}
              className="p-1 rounded-sm hover:bg-(--surface-2) ink-muted"
              title={t('section.edit')}
              aria-label={t('section.edit')}
            >
              <Icon name="pencil" size={11} />
            </button>
          )}
          {onMoveSection && (
            <button
              ref={moveButtonRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={sectionMenuOpen}
              onClick={(e) => { e.stopPropagation(); setSectionMenuOpen(v => !v); }}
              className="p-1 rounded-sm hover:bg-(--surface-2) ink-muted"
              title={t('section.moveTitle')}
              aria-label={t('section.move')}
            >
              <Icon name="move" size={11} />
            </button>
          )}
          {onHeaderDelete && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                // No cards under it: deleted at once.
                if (sectionCardCount > 0) setConfirmDelete(true);
                else onHeaderDelete(card.id);
              }}
              className="p-1 rounded-sm hover:bg-(--surface-2) ink-muted"
              title={t('section.deleteNamed', { title: card.title })}
              aria-label={t('section.delete')}
            >
              <Icon name="trash" size={11} />
            </button>
          )}
        </div>
        {confirmDelete && (
          <HeaderDeleteDialog
            title={card.title}
            count={sectionCardCount || 0}
            above={getHeadingAbove ? getHeadingAbove(card.id) : null}
            onConfirm={() => { setConfirmDelete(false); onHeaderDelete!(card.id); }}
            onCancel={() => setConfirmDelete(false)}
          />
        )}
        {sectionMenuOpen && onMoveSection && (
          <MoveMenu
            anchorRef={moveButtonRef}
            align="right"
            title={card.title}
            count={sectionCardCount || 0}
            ariaLabel={t('section.move')}
            groups={getSectionMoveLayout ? getSectionMoveLayout(card.id) : []}
            slotLabel={slot => sectionSlotLabel(slot, sectionCardCount > 0)}
            onSelect={(group, slot) => {
              setSectionMenuOpen(false);
              onMoveSection(card.id, { columnId: group.columnId, insertBeforeId: slot.insertBeforeId });
            }}
            onClose={() => setSectionMenuOpen(false)}
          />
        )}
      </div>
    );
  }
  const valueColor = valueDotColor(card.priority);
  const preview = stripHtml(card.description).slice(0, 120);
  const dateText = dateLabel(card, columnId);
  return (
    <div
      ref={setNodeRef}
      style={style}
      className="flex items-stretch border-b border-soft hover:bg-(--surface-2) transition-colors"
    >
      {valueColor ? (
        <span
          className="w-1 shrink-0"
          style={{ background: valueColor }}
          aria-hidden
        />
      ) : (
        <span className="w-1 shrink-0" aria-hidden />
      )}
      <button
        type="button"
        {...attributes}
        {...listeners}
        onClick={() => onSelectCard(card.id)}
        className="flex-1 min-w-0 flex items-center gap-2 px-3 py-2 text-left cursor-grab active:cursor-grabbing text-[12px] leading-tight"
        title={card.title}
      >
        <span className="font-medium truncate shrink-0 max-w-[45%]">{card.title}</span>
        {preview && (
          <>
            <span className="ink-muted shrink-0">·</span>
            <span className="ink-muted truncate flex-1 min-w-0">{preview}</span>
          </>
        )}
        {card.type && (
          <span className="text-[9px] font-semibold uppercase surface-2 px-1.5 py-0.5 rounded-sm ink-muted shrink-0">
            {typeLabel(card.type) || card.type}
          </span>
        )}
        {card.size && (
          <span className="text-[9px] font-semibold surface-2 px-1.5 py-0.5 rounded-sm ink-muted shrink-0 tabular-nums">
            {card.size}
          </span>
        )}
        <ChecklistCount items={card.checklist} className="text-[10px] ink-muted shrink-0" />
        <CommentCount comments={card.comments} className="text-[10px] ink-muted shrink-0" />
        {/* The same date as on the card (dateLabel). */}
        {dateText && (
          <span className="text-[10px] ink-muted tabular-nums shrink-0 hidden md:inline">
            {dateText}
          </span>
        )}
      </button>
    </div>
  );
}

export default function ColumnListView({ column, onSelectCard, onClose, onCreateCard, onCreateHeader, onHeaderUpdate, onHeaderDelete, onMoveSection, getSectionMoveLayout, getHeadingAbove, getSectionCardCount = null, sortStrategy = verticalListSortingStrategy, extraCount = 0, headerDragDisabled = false, createInColumn, createPosition }: {
  column: BoardColumn; onSelectCard: (cardId: string) => void; onClose: () => void;
  onCreateCard?: CreateCard; onCreateHeader?: CreateHeader;
  onHeaderUpdate?: HeaderUpdate; onHeaderDelete?: HeaderDelete;
  onMoveSection?: MoveSection; getSectionMoveLayout?: SectionMoveLayout; getHeadingAbove?: HeadingAbove;
  getSectionCardCount?: ((headerId: string) => number) | null;
  sortStrategy?: SortingStrategy; extraCount?: number; headerDragDisabled?: boolean;
  createInColumn: string | null; createPosition: number | null;
}) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose?.();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Scrolls to the place where the new card will be.
  const createMarkerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (createInColumn === column.id && createMarkerRef.current) {
      createMarkerRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [createInColumn, createPosition, column.id]);

  // The field for a new heading.
  const [headerInputOpen, setHeaderInputOpen] = useState(false);
  const [headerDraft, setHeaderDraft] = useState('');
  const headerInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headerInputOpen) headerInputRef.current?.focus();
  }, [headerInputOpen]);

  const cards = column.cards;
  // extraCount: the cards under a heading that is being dragged (see Column.tsx).
  const totalCount = cards.filter(c => !c.isHeader).length + extraCount;
  const itemIds = cards.map(c => c.id);
  // null when the form is not open for this column.
  const effectiveCreatePos = createInColumn !== column.id
    ? null
    : (typeof createPosition === 'number' ? createPosition : 0);
  const handleCreateCardAt = (position: number) => onCreateCard?.(column.id, position);
  const handleCreateHeaderAt = (title: string, position: number) =>
    onCreateHeader?.(column.id, position, title);
  const commitTopHeader = () => {
    const title = headerDraft.trim();
    setHeaderInputOpen(false);
    setHeaderDraft('');
    if (title) Promise.resolve(handleCreateHeaderAt(title, 0)).catch(() => {});
  };

  return (
    <div
      data-fidelity="column-list"
      className="flex-1 min-w-0 surface rounded-xl border border-soft flex flex-col"
    >
      {/* The buttons here add at the top. */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-soft shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span data-fidelity="column-name" className="text-[13px] font-semibold truncate">{column.name}</span>
          <span data-fidelity="column-count" className="text-[10px] font-semibold tabular-nums ink-muted surface-2 px-1.5 py-0.5 rounded-full leading-none">{totalCount}</span>
          <span className="text-[10px] ink-muted italic ml-2">{t('list.mode')}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => handleCreateCardAt(0)}
            className="text-[11px] font-medium p-1 rounded-sm surface-2 border border-soft hover:opacity-80 leading-none inline-flex items-center"
            title={t('list.addCardTop')}
            aria-label={t('list.addCardTop')}
          >
            <Icon name="card-plus" size={14} />
          </button>
          <button
            type="button"
            onClick={() => setHeaderInputOpen(true)}
            className="text-[11px] font-medium p-1 rounded-sm surface-2 border border-soft hover:opacity-80 leading-none inline-flex items-center"
            title={t('column.addHeaderTop')}
            aria-label={t('column.addHeaderTop')}
          >
            <Icon name="heading-plus" size={14} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="text-[11px] font-medium p-1 rounded-sm surface-2 border border-soft hover:opacity-80 leading-none inline-flex items-center"
            title={t('list.close')}
            aria-label={t('list.close')}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      </div>
      {/* The field for a new heading. */}
      {headerInputOpen && (
        <div className="px-3 py-1 border-b border-soft surface-subtle shrink-0">
          <input
            ref={headerInputRef}
            type="text"
            value={headerDraft}
            onChange={e => setHeaderDraft(e.target.value)}
            onBlur={commitTopHeader}
            onKeyDown={e => {
              if (e.key === 'Escape') { e.preventDefault(); setHeaderInputOpen(false); setHeaderDraft(''); }
              if (e.key === 'Enter') { e.preventDefault(); commitTopHeader(); }
            }}
            placeholder={t('section.inputPlaceholder')}
            className="w-full text-[11px] font-semibold uppercase tracking-wider surface border border-soft rounded-sm px-2 py-1 outline-hidden focus:ring-2 focus:ring-blue-400/40"
          />
        </div>
      )}
      <div className="flex-1 overflow-y-auto">
        {cards.length === 0 && (
          <div className="px-3 py-4 text-[12px] ink-muted italic flex items-center gap-2">
            <span>{t('list.empty')}</span>
            <button
              type="button"
              onClick={() => handleCreateCardAt(0)}
              className="text-[11px] underline hover:opacity-80"
            >
              {t('list.addFirst')}
            </button>
          </div>
        )}
        <SortableContext items={itemIds} strategy={sortStrategy}>
          {cards.length > 0 && (
            <ListInsertSlot
              position={0}
              onCreateCard={handleCreateCardAt}
              onCreateHeader={handleCreateHeaderAt}
              isCreatingHere={effectiveCreatePos === 0}
              markerRef={effectiveCreatePos === 0 ? createMarkerRef : null}
            />
          )}
          {cards.map((card, idx) => (
            <div key={card.id}>
              <ListRow
                card={card}
                columnId={column.id}
                onSelectCard={onSelectCard}
                onHeaderUpdate={onHeaderUpdate}
                onHeaderDelete={onHeaderDelete}
                onMoveSection={card.isHeader ? onMoveSection : undefined}
                getSectionMoveLayout={card.isHeader ? getSectionMoveLayout : undefined}
                getHeadingAbove={getHeadingAbove}
                sectionCardCount={card.isHeader && getSectionCardCount ? getSectionCardCount(card.id) : 0}
                dragDisabled={card.isHeader && headerDragDisabled}
              />
              <ListInsertSlot
                position={idx + 1}
                onCreateCard={handleCreateCardAt}
                onCreateHeader={handleCreateHeaderAt}
                isCreatingHere={effectiveCreatePos === idx + 1}
                markerRef={effectiveCreatePos === idx + 1 ? createMarkerRef : null}
              />
            </div>
          ))}
        </SortableContext>
      </div>
    </div>
  );
}
