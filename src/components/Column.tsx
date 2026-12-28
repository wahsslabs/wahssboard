import { Fragment, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, type SortingStrategy } from '@dnd-kit/sortable';
import Card from './Card.tsx';
import type { HeaderUpdate, HeaderDelete, HeadingAbove, MoveSection, SectionMoveLayout } from './Card.tsx';
import Icon, { columnIconName } from './Icon.tsx';
import ColumnMenu from './ColumnMenu.tsx';
import type { ColumnHolds } from '../lib/hiddenColumns.ts';
import { collapsesToRight } from '../lib/columnRow.ts';
import { t } from '../lib/i18n.ts';

// Without a position the server chooses the place.
export type CreateHeader = (columnId: string, position: number, title: string) => Promise<unknown> | void;
export type CreateCard = (columnId: string, position?: number) => void;
// A column from GET /api/board.
export type BoardColumn = { id: string; name: string; writable: boolean; custom?: boolean; cards: any[] };

function HeaderInlineInput({ onCommit, onCancel, placeholder = t('section.newPlaceholder') }: {
  onCommit: (title: string) => void; onCancel: () => void; placeholder?: string;
}) {
  const [value, setValue] = useState('');
  const committedRef = useRef(false);
  function commit() {
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = value.trim();
    if (trimmed) onCommit(trimmed);
    else onCancel();
  }
  function cancel() {
    if (committedRef.current) return;
    committedRef.current = true;
    onCancel();
  }
  return (
    <input
      autoFocus
      value={value}
      onChange={e => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      }}
      placeholder={placeholder}
      className="w-full px-2 py-1 text-[11px] font-semibold uppercase tracking-wide surface-2 border border-soft rounded-sm outline-hidden focus:ring-2 focus:ring-blue-400/40"
    />
  );
}

// The space between two cards. A click opens a box with "card" and "section heading", and a
// click outside closes it.
//
// `isCreatingHere`: the form for a new card is open for exactly this place, which then
// shows a dashed box where the card will be. markerRef lets Column scroll to it.
function InsertSlot({ onCreateCard, onCreateHeader, disabled, isCreatingHere, markerRef }: {
  onCreateCard: () => void; onCreateHeader: (title: string) => Promise<unknown> | void;
  disabled: boolean; isCreatingHere: boolean; markerRef: RefObject<HTMLDivElement | null> | null;
}) {
  // 'collapsed' | 'choose' | 'editing-header'
  const [state, setState] = useState('collapsed');
  const containerRef = useRef<HTMLDivElement>(null);

  // A click outside closes the box. While a heading is written, the field's own blur does
  // it.
  useEffect(() => {
    if (state !== 'choose') return;
    function onDocPointerDown(e: MouseEvent | TouchEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setState('collapsed');
      }
    }
    document.addEventListener('mousedown', onDocPointerDown);
    document.addEventListener('touchstart', onDocPointerDown);
    return () => {
      document.removeEventListener('mousedown', onDocPointerDown);
      document.removeEventListener('touchstart', onDocPointerDown);
    };
  }, [state]);

  // Must come AFTER all hooks.
  if (isCreatingHere) {
    return (
      <div
        ref={markerRef}
        className="my-1 border-2 border-dashed border-neutral-400 dark:border-neutral-600 rounded-md h-10"
        aria-label={t('insert.placeholder')}
      />
    );
  }

  if (state === 'editing-header') {
    return (
      <div ref={containerRef} className="my-1 border-2 border-dashed border-neutral-400 dark:border-neutral-600 rounded-md p-1.5">
        <HeaderInlineInput
          onCommit={(title) => { setState('collapsed'); Promise.resolve(onCreateHeader(title)).catch(() => {}); }}
          onCancel={() => setState('collapsed')}
        />
      </div>
    );
  }
  if (state === 'choose') {
    return (
      <div ref={containerRef} className="my-1 border-2 border-dashed border-neutral-400 dark:border-neutral-600 rounded-md p-1.5 flex gap-1.5 items-center">
        <button
          type="button"
          onClick={() => { setState('collapsed'); onCreateCard(); }}
          className="flex-1 px-2 py-1 text-xs font-medium surface-2 border border-soft rounded-sm hover:opacity-80"
        >
          {t('insert.card')}
        </button>
        <button
          type="button"
          onClick={() => setState('editing-header')}
          className="flex-1 px-2 py-1 text-xs font-medium surface-2 border border-soft rounded-sm hover:opacity-80"
        >
          {t('insert.header')}
        </button>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={disabled ? undefined : (e) => {
        e.stopPropagation();
        e.currentTarget.blur();
        setState('choose');
      }}
      disabled={disabled}
      className={`insert-line hidden sm:flex items-center justify-center w-full h-2 ${disabled ? 'cursor-default' : 'cursor-pointer'}`}
      aria-label={t('insert.here')}
    >
      <span className="insert-line-bar block w-3/4 h-[2px] rounded-full bg-neutral-400 dark:bg-neutral-600" />
    </button>
  );
}

// `lockedByCardId`: cardId → who holds the lock, without our own.
export default function Column({ column, onSelectCard, onCreateCard, onCreateHeader, onHeaderUpdate, onHeaderDelete, isDragTarget, dragDisabled, flashCardId, lockedByCardId, pendingByCardId, createInColumn, createPosition, onMoveSection, getSectionMoveLayout, getHeadingAbove, getSectionCardCount = null, sortStrategy = verticalListSortingStrategy, extraCount = 0, headerDragDisabled = false, onCollapse, onExpand, onRename = null, onDelete = null, holds = null, foot = null }: {
  column: BoardColumn; onSelectCard: (cardId: string) => void;
  onCreateCard?: CreateCard; onCreateHeader?: CreateHeader;
  onHeaderUpdate?: HeaderUpdate; onHeaderDelete?: HeaderDelete;
  isDragTarget: boolean; dragDisabled: boolean; flashCardId: string | null;
  lockedByCardId: Map<string, string> | null; pendingByCardId: Map<string, string> | null;
  createInColumn: string | null; createPosition: number | null;
  onMoveSection?: MoveSection; getSectionMoveLayout?: SectionMoveLayout; getHeadingAbove?: HeadingAbove;
  getSectionCardCount?: ((headerId: string) => number) | null;
  sortStrategy?: SortingStrategy; extraCount?: number; headerDragDisabled?: boolean;
  // null: no button.
  onCollapse?: (() => void) | null; onExpand?: (() => void) | null;
  // null: the column cannot be renamed or deleted. Without both there is no menu.
  onRename?: (() => void) | null; onDelete?: (() => void) | null;
  // Everything in the column, also what a filter hides.
  holds?: ColumnHolds | null; foot?: ReactNode;
}) {
  // Scrolls to the place where the new card will be.
  const createMarkerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (createInColumn === column.id && createMarkerRef.current) {
      // 'smooth' gets lost on iOS.
      createMarkerRef.current.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    }
  }, [createInColumn, createPosition, column.id]);

  // Where the server puts the card when no position is given: before the first section
  // heading, otherwise last.
  const firstHeaderIdx = column.cards.findIndex(c => c.isHeader);
  const effectiveCreatePos = createInColumn !== column.id
    ? null
    : (createPosition !== null
        ? createPosition
        : (firstHeaderIdx >= 0 ? firstHeaderIdx : column.cards.length));
  // `isOver` is not used: Board works out the target, so that the mark does not flicker
  // when the pointer passes a card.
  const { setNodeRef } = useDroppable({
    id: column.id,
    data: { columnId: column.id }
  });
  // extraCount: the cards under a heading that is being dragged. They are out of the view
  // but still in the column.
  const cardCount = column.cards.filter(c => !c.isHeader).length + extraCount;
  const readOnly = !column.writable;
  const showInsertSlots = !readOnly && onCreateCard && onCreateHeader;
  // The field for a new heading at the top of the column.
  const [headerInlineAtTop, setHeaderInlineAtTop] = useState(false);

  return (
    <div
      ref={setNodeRef}
      data-fidelity="column"
      className={`cols-column flex flex-col w-[280px] sm:w-[300px] shrink-0 surface rounded-xl border border-soft ${isDragTarget ? 'over' : ''}`}
    >
      <div className="flex items-center justify-between px-3 py-2 border-b border-soft">
        <div className="flex items-center gap-2 min-w-0">
          <Icon name={columnIconName(column.id)} size={15} className="ink-muted" />
          <span data-fidelity="column-name" className="text-[13px] font-semibold truncate" title={column.name}>{column.name}</span>
          <span data-fidelity="column-count" className="text-[10px] font-semibold tabular-nums ink-muted surface-2 px-1.5 py-0.5 rounded-full leading-none">{cardCount}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {readOnly && <span className="text-[10px] ink-muted uppercase">{t('column.readOnly')}</span>}
          {/* The buttons to add something are last, so that they are in the same place
              in every column. */}
          {onExpand && (
            <button
              type="button"
              onClick={onExpand}
              className="hidden sm:inline-flex w-[26px] h-[26px] rounded-md surface border border-soft ink-muted hover:bg-(--surface-2) hover:text-(--ink) leading-none items-center justify-center"
              title={t('column.listTitle', { name: column.name })}
              aria-label={t('column.listAria', { name: column.name })}
            >
              <Icon name="list" size={13} />
            </button>
          )}
          {onCollapse && (
            <button
              type="button"
              onClick={onCollapse}
              data-col-collapse
              className="w-[26px] h-[26px] rounded-md surface border border-soft ink-muted hover:bg-(--surface-2) hover:text-(--ink) leading-none inline-flex items-center justify-center"
              title={t('column.collapse', { name: column.name })}
              aria-label={t('column.collapse', { name: column.name })}
            >
              <Icon name={collapsesToRight(column.id) ? 'chevrons-right' : 'chevrons-left'} size={13} />
            </button>
          )}
          {(onRename || onDelete) && <ColumnMenu column={column} holds={holds} onRename={onRename} onDelete={onDelete} />}
          {!readOnly && onCreateHeader && (
            <button
              type="button"
              onClick={() => setHeaderInlineAtTop(true)}
              className="w-[26px] h-[26px] rounded-md surface border border-soft ink-muted hover:bg-(--surface-2) hover:text-(--ink) leading-none inline-flex items-center justify-center"
              title={t('column.addHeaderTop')}
              aria-label={t('column.addHeader')}
            >
              <Icon name="heading" size={13} />
            </button>
          )}
          {!readOnly && onCreateCard && (
            <button
              type="button"
              onClick={() => onCreateCard(column.id)}
              data-fidelity="col-action"
              className="w-[26px] h-[26px] rounded-md surface border border-soft ink-muted hover:bg-(--surface-2) hover:text-(--ink) leading-none inline-flex items-center justify-center"
              title={t('column.addCardTitle')}
              aria-label={t('column.addCard')}
            >
              <Icon name="plus" size={13} />
            </button>
          )}
        </div>
      </div>
      <SortableContext items={column.cards.map(c => c.id)} strategy={sortStrategy}>
        <div data-col-scroll={column.id} className="p-2 flex-1 overflow-y-auto min-h-[80px]">
          {headerInlineAtTop && (
            <div className="my-1 border-2 border-dashed border-neutral-400 dark:border-neutral-600 rounded-md p-1.5">
              <HeaderInlineInput
                onCommit={(title) => {
                  setHeaderInlineAtTop(false);
                  Promise.resolve(onCreateHeader!(column.id, 0, title)).catch(() => {});
                }}
                onCancel={() => setHeaderInlineAtTop(false)}
              />
            </div>
          )}
          {/* An empty column has a place to insert too. */}
          {column.cards.length === 0 && showInsertSlots && (
            <InsertSlot
              onCreateCard={() => onCreateCard(column.id, 0)}
              onCreateHeader={(title) => onCreateHeader(column.id, 0, title)}
              disabled={dragDisabled}
              isCreatingHere={effectiveCreatePos === 0}
              markerRef={effectiveCreatePos === 0 ? createMarkerRef : null}
            />
          )}
          {column.cards.map((card, idx) => (
            <Fragment key={card.id}>
              {showInsertSlots && idx === 0 && (
                <InsertSlot
                  onCreateCard={() => onCreateCard(column.id, 0)}
                  onCreateHeader={(title) => onCreateHeader(column.id, 0, title)}
                  disabled={dragDisabled}
                  isCreatingHere={effectiveCreatePos === 0}
                  markerRef={effectiveCreatePos === 0 ? createMarkerRef : null}
                />
              )}
              <Card
                card={card}
                columnId={column.id}
                readOnly={readOnly}
                onSelect={onSelectCard}
                onHeaderUpdate={onHeaderUpdate}
                onHeaderDelete={onHeaderDelete}
                // With a filter a heading cannot be dragged: the placeholder could not show
                // where the section lands among hidden cards. The menu still works.
                dragDisabled={dragDisabled || (card.isHeader && headerDragDisabled)}
                isFlashing={card.id === flashCardId}
                lockedBy={lockedByCardId ? lockedByCardId.get(card.id) || null : null}
                pendingState={pendingByCardId ? pendingByCardId.get(card.id) || null : null}
                onMoveSection={card.isHeader ? onMoveSection : undefined}
                getSectionMoveLayout={card.isHeader ? getSectionMoveLayout : undefined}
                getHeadingAbove={getHeadingAbove}
                sectionCardCount={card.isHeader && getSectionCardCount ? getSectionCardCount(card.id) : 0}
              />
              {showInsertSlots && (
                <InsertSlot
                  onCreateCard={() => onCreateCard(column.id, idx + 1)}
                  onCreateHeader={(title) => onCreateHeader(column.id, idx + 1, title)}
                  disabled={dragDisabled}
                  isCreatingHere={effectiveCreatePos === idx + 1}
                  markerRef={effectiveCreatePos === idx + 1 ? createMarkerRef : null}
                />
              )}
            </Fragment>
          ))}
        </div>
      </SortableContext>
      {foot}
    </div>
  );
}
