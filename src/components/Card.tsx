import { useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import ChecklistCount from './ChecklistCount.tsx';
import CommentCount from './CommentCount.tsx';
import Icon from './Icon.tsx';
import MoveMenu from './MoveMenu.tsx';
import { assignedOnCard } from '../lib/assigned.ts';
import { useTeam } from '../lib/useTeam.ts';
import { sectionSlotLabel, type MoveGroup } from '../lib/sectionMoveLayout.ts';
import type { SectionSlot } from '../../server/section-move.ts';
import HeaderDeleteDialog from './HeaderDeleteDialog.tsx';
import { t, tn, locale } from '../lib/i18n.ts';
import { cardWarnings } from '../lib/serverText.ts';
import { priorityLabel, typeLabel } from '../lib/fieldLabels.ts';
import { priorityStripeClass } from '../lib/valueColors.ts';

// The value of the card is only shown as a coloured edge to the left (lib/valueColors.ts),
// so that the type badge is the only colour inside the card.

const TYPE_BADGE_CLASS: Record<string, string> = {
  'story': 'bg-(--type-story-bg) text-(--type-story-fg)',
  'task':  'bg-(--type-task-bg) text-(--type-task-fg)',
  'bug':   'bg-(--type-bug-bg) text-(--type-bug-fg)',
  'discuss': 'bg-(--type-discuss-bg) text-(--type-discuss-fg)',
  'design':  'bg-(--type-design-bg) text-(--type-design-fg)'
};

function typeBadge(type: string | undefined) {
  if (!type) return null;
  const key = type.toLowerCase().split(' ')[0];
  const cls = TYPE_BADGE_CLASS[key];
  return cls ? { label: (typeLabel(key) || key).toLocaleUpperCase(locale()), cls } : null;
}

// The label inside a sentence. An unknown value is shown as it is in the file.
function priorityText(priority: string) {
  const known = priorityLabel(priority);
  return known ? known.toLocaleLowerCase(locale()) : priority;
}

// Columns where the planned date is not shown on the card: work that has begun has no date
// to be picked up, and Done shows when it was completed. A list of exceptions, so that a
// new or custom column shows the date, as the server does (DUE_EXCLUDED_COLUMNS).
const NOT_PLANNED_COLS = new Set(['doing', 'done']);

// Shows only a planned date, or when the card was completed. Other dates are in the panel.
// The list view uses it too. The server removes the completed date when a card leaves Done.
export function dateLabel(card: any, columnId: string) {
  if (columnId === 'done' && card.done) return `✓ ${card.done}`;
  if (!NOT_PLANNED_COLS.has(columnId) && card.planned) return `📅 ${card.planned}`;
  return null;
}

// `lockedBy` is who holds a lock on the card, never ourselves.
//
// `pendingState` is about the panel's save of the card (lib/pendingSaves.ts). 'pending': it
// waits for a commit hook, and the card already shows the new values. 'failed': it did not
// land. The mark stays until the card is opened, and the text is kept as a draft.
export type HeaderUpdate = (headerId: string, title: string) => void;
export type HeaderDelete = (headerId: string) => void;
// `dest` as in computeSectionMove (server/section-move.ts).
export type MoveSection = (headerId: string, dest: { columnId: string; insertBeforeId?: string | null }) => void;
export type SectionMoveLayout = (headerId: string) => MoveGroup<SectionSlot>[];
// The title of the heading above, or null.
export type HeadingAbove = (headerId: string) => string | null;

// `card` is a card from GET /api/board.
export default function Card({ card, columnId, readOnly, onSelect, dragDisabled, isFlashing, lockedBy, pendingState, onHeaderUpdate, onHeaderDelete, onMoveSection, getSectionMoveLayout, getHeadingAbove, sectionCardCount }: {
  card: any; columnId: string; readOnly: boolean; onSelect?: (cardId: string) => void;
  dragDisabled: boolean; isFlashing: boolean; lockedBy: string | null; pendingState: string | null;
  onHeaderUpdate?: HeaderUpdate; onHeaderDelete?: HeaderDelete;
  onMoveSection?: MoveSection; getSectionMoveLayout?: SectionMoveLayout; getHeadingAbove?: HeadingAbove; sectionCardCount: number;
}) {
  const team = useTeam();
  const [isEditingHeader, setIsEditingHeader] = useState(false);
  const [editHeaderTitle, setEditHeaderTitle] = useState(card?.title || '');
  // The buttons of a section heading are shown on hover, or after a press on the heading,
  // which is the way on a touch screen.
  const [headerActionsVisible, setHeaderActionsVisible] = useState(false);
  const [sectionMenuOpen, setSectionMenuOpen] = useState(false);
  // The menu is placed at the button.
  const moveButtonRef = useRef<HTMLButtonElement>(null);
  // Only asked when there are cards under the heading.
  const [confirmDelete, setConfirmDelete] = useState(false);
  const {
    attributes, listeners, setNodeRef, transform, transition, isDragging, isSorting
  } = useSortable({ id: card.id, disabled: readOnly || dragDisabled });

  const style: import('react').CSSProperties = {
    transform: CSS.Translate.toString(transform),
    // Only while sorting. Otherwise the cards would slide once more when the board is
    // updated after a drop.
    transition: isSorting ? transition : 'none',
    // Lets the page scroll in both directions from a card. The drag starts by time or
    // distance and does not need this turned off.
    touchAction: 'auto',
    // Otherwise a long press in iOS Safari opens the magnifier instead of starting a drag.
    WebkitTouchCallout: 'none',
    WebkitUserSelect: 'none'
  };

  if (card.isHeader) {
    function commitHeaderEdit() {
      const next = editHeaderTitle.trim();
      if (next && next !== card.title && onHeaderUpdate) onHeaderUpdate(card.id, next);
      setIsEditingHeader(false);
    }
    function cancelHeaderEdit() {
      setEditHeaderTitle(card.title || '');
      setIsEditingHeader(false);
    }
    return (
      <div
        ref={setNodeRef}
        style={style}
        {...(isEditingHeader ? {} : attributes)}
        {...(isEditingHeader ? {} : listeners)}
        onMouseLeave={() => setHeaderActionsVisible(false)}
        // A dragged heading is the placeholder of the whole section and shows how many
        // cards follow.
        data-section-count={isDragging && sectionCardCount > 0 ? sectionCardCount : undefined}
        data-heading-row={card.id}
        className={`no-touch-callout select-none group/header ${dragDisabled ? '' : 'cursor-grab active:cursor-grabbing'} ${isDragging ? 'section-pile-placeholder' : ''}`}
      >
        {isEditingHeader ? (
          <div className="px-3 pt-4 pb-1">
            <input
              autoFocus
              value={editHeaderTitle}
              onChange={e => setEditHeaderTitle(e.target.value)}
              onBlur={commitHeaderEdit}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); commitHeaderEdit(); }
                if (e.key === 'Escape') { e.preventDefault(); cancelHeaderEdit(); }
              }}
              className="w-full px-2 py-1 text-[11px] font-semibold uppercase tracking-wide surface-2 border border-soft rounded-sm"
            />
          </div>
        ) : (
          // The buttons are placed on top, so that they do not take width from a long title
          // when they are hidden.
          <div className="relative px-3 pt-4 pb-1 text-[11px] font-semibold uppercase tracking-wide ink-muted">
            <span
              data-fidelity="header-card-title"
              onClick={() => setHeaderActionsVisible(v => !v)}
              className="block cursor-pointer wrap-break-word whitespace-normal pr-12"
            >
              {card.headingLevel === 4 ? '· ' : ''}{card.title}
              {isDragging && sectionCardCount > 0 && <span className="section-pile-chip">{tn('board.pile', sectionCardCount)}</span>}
            </span>
            {!readOnly && onHeaderUpdate && (
              <span
                className={`header-actions absolute right-2 top-3 flex gap-1 text-xs px-1 rounded-sm backdrop-blur-xs bg-(--surface)/70 transition-opacity ${headerActionsVisible || sectionMenuOpen ? 'opacity-100' : 'opacity-0 group-hover/header:opacity-100'}`}
              >
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); setEditHeaderTitle(card.title || ''); setIsEditingHeader(true); }}
                  className="p-1 hover:opacity-80 flex items-center justify-center"
                  aria-label={t('section.edit')}
                  title={t('common.edit')}
                >
                  <Icon name="pencil" size={13} />
                </button>
                {onMoveSection && (
                  <button
                    ref={moveButtonRef}
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={sectionMenuOpen}
                    onClick={(e) => { e.stopPropagation(); setSectionMenuOpen(v => !v); }}
                    className="p-1 hover:opacity-80 flex items-center justify-center"
                    aria-label={t('section.move')}
                    title={t('section.moveTitle')}
                  >
                    <Icon name="move" size={13} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    // No cards under it: deleted at once.
                    if (sectionCardCount > 0) setConfirmDelete(true);
                    else onHeaderDelete?.(card.id);
                  }}
                  className="p-1 hover:opacity-80 flex items-center justify-center"
                  aria-label={t('section.delete')}
                  title={t('common.remove')}
                >
                  <Icon name="trash" size={13} />
                </button>
              </span>
            )}
            {confirmDelete && (
              <HeaderDeleteDialog
                title={card.title}
                count={sectionCardCount || 0}
                above={getHeadingAbove ? getHeadingAbove(card.id) : null}
                onConfirm={() => { setConfirmDelete(false); onHeaderDelete?.(card.id); }}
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
        )}
        {/* Warnings are shown here too. A card whose fields were swallowed by an open
            HTML comment is read as a heading, and that is when the warning matters
            most. */}
        {card.warnings && card.warnings.length > 0 && (
          <div data-fidelity="header-card-warn" className="px-3 pb-3 -mt-1 text-[10px] text-amber-700 dark:text-amber-400 leading-snug">
            {cardWarnings(card).map((w, i) => (
              <div key={i} className="flex items-start gap-1">
                <Icon name="alert-triangle" size={11} className="mt-[2px] shrink-0" />
                <span>{w}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  const dateText = dateLabel(card, columnId);
  const badge = typeBadge(card.type);
  const assigned = assignedOnCard(card.assigned, team);
  const hasWarnings = card.warnings && card.warnings.length > 0;
  const stripe = priorityStripeClass(card.priority);

  // Without content the row would leave an empty space under the title.
  const hasMeta = Boolean(badge || assigned || card.size || card.checklist?.length || dateText || lockedBy || pendingState);

  function handleClick(e: MouseEvent) {
    e.stopPropagation();
    if (onSelect) onSelect(card.id);
  }

  // The card has focus, and Enter or space opens the panel, where it can be moved without
  // dragging. Only when the card ITSELF has focus, not something in it.
  function handleKeyDown(e: KeyboardEvent) {
    if (e.target !== e.currentTarget) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (onSelect) onSelect(card.id);
  }

  // Locked comes first: it is the only one that says "do not touch the card now".
  const borderClass = lockedBy
    ? 'card-locked'
    : isFlashing
      ? 'border-amber-400 ring-2 ring-amber-300 dark:ring-amber-700'
      : hasWarnings ? 'border-amber-400/60' : 'border-soft';

  return (
    <div
      ref={setNodeRef}
      data-fidelity="card"
      style={style}
      {...attributes}
      {...listeners}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      className={`no-touch-callout group relative rounded-lg border ${borderClass} surface-card card-shadow pl-4 pr-3 py-2 mb-1 ${dragDisabled ? '' : 'cursor-grab active:cursor-grabbing'} select-none transition-shadow overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-(--accent) ${isDragging ? 'dragging' : ''}`}
      title={lockedBy ? t('card.lockedBy', { name: lockedBy }) : (card.priority ? t('card.priorityTitle', { value: priorityText(card.priority) }) : undefined)}
    >
      {stripe && (
        <span data-fidelity="card-stripe" className={`absolute left-0 top-0 bottom-0 w-[5px] ${stripe}`} aria-hidden="true" />
      )}
      <div data-fidelity="card-title" className="text-sm font-medium leading-tight">{card.title}</div>
      {hasMeta && (
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] ink-muted">
        {badge && (
          <span data-fidelity="type-badge" className={`px-1.5 py-0.5 rounded-sm font-semibold tracking-wider ${badge.cls}`}>
            {badge.label}
          </span>
        )}
        {assigned && (
          <span
            data-fidelity="assigned-icon"
            className="inline-flex items-center gap-1 min-w-0 max-w-full"
            title={t('card.assignedTitle', { name: assigned.label })}
          >
            {assigned.icon && <Icon name={assigned.icon} size={13} />}
            <span className={assigned.showName ? 'truncate' : 'sr-only'}>{assigned.label}</span>
          </span>
        )}
        {card.size && (
          <span
            className="px-1.5 py-0.5 rounded-sm surface-2 font-semibold tracking-wider uppercase ink-muted"
            title={t('card.sizeTitle')}
          >
            {card.size}
          </span>
        )}
        <ChecklistCount items={card.checklist} />
        <CommentCount comments={card.comments} />
        {dateText && <span data-fidelity="card-date">{dateText}</span>}
        {lockedBy && (
          <span
            data-fidelity="card-lock"
            className="card-lock inline-flex items-center gap-1"
            title={t('card.lockedBy', { name: lockedBy })}
          >
            <Icon name="lock" size={11} stroke={2} /> {t('card.locked')}
          </span>
        )}
        {pendingState === 'pending' && (
          <span
            data-fidelity="card-pending"
            className="ml-auto inline-flex items-center gap-1 ink-muted"
            title={t('card.pendingTitle')}
          >
            <Icon name="pause-circle" size={11} /> {t('card.pending')}
          </span>
        )}
        {pendingState === 'failed' && (
          <span
            data-fidelity="card-pending-failed"
            className="ml-auto inline-flex items-center gap-1 font-semibold text-(--prio-medium)"
            title={t('card.failedTitle')}
          >
            <Icon name="alert-triangle" size={11} stroke={2} /> {t('card.failed')}
          </span>
        )}
      </div>
      )}
      {hasWarnings && (
        <div className="mt-1.5 text-[10px] text-amber-700 dark:text-amber-400 leading-snug">
          {cardWarnings(card).map((w, i) => (
            <div key={i} className="flex items-start gap-1">
              <Icon name="alert-triangle" size={11} className="mt-[2px]" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
