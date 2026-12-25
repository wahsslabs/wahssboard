// A collapsed column: name and number of cards. A click opens it. Its drop target has the
// same id as the full column, so a card can be dropped on it. acceptsDrop=false turns that
// off in the list view.

import { useDroppable } from '@dnd-kit/core';
import Icon, { columnIconName } from './Icon.tsx';
import { t } from '../lib/i18n.ts';

// From GET /api/board, only the fields used here.
type SpineColumn = { id: string; name: string; emoji?: string; cards: { isHeader?: boolean }[] };

export default function SpineStrip({ column, onExpand, acceptsDrop = true, isDragTarget = false }: {
  column: SpineColumn; onExpand: () => void; acceptsDrop?: boolean; isDragTarget?: boolean;
}) {
  const cardCount = column.cards.filter(c => !c.isHeader).length;
  const iconName = columnIconName(column.id);
  const { setNodeRef, isOver } = useDroppable({
    id: column.id,
    data: { columnId: column.id, isSpine: true },
    disabled: !acceptsDrop,
  });
  const showOver = acceptsDrop && (isOver || isDragTarget);
  return (
    <div
      ref={setNodeRef}
      data-fidelity="column-spine"
      className={`cols-spine w-[44px] shrink-0 surface rounded-xl border ${showOver ? 'border-dashed border-2 border-(--accent)' : 'border-soft'} transition-colors`}
    >
      <button
        type="button"
        onClick={onExpand}
        className="spine-hover w-full h-full flex flex-col items-center justify-start py-2 gap-2 transition-colors rounded-xl"
        title={t('column.showTitle', { name: column.name })}
        aria-label={t('column.showAria', { name: column.name })}
      >
        {iconName
          ? <Icon name={iconName} size={14} className="ink-muted" />
          : column.emoji ? <span className="text-base leading-none">{column.emoji}</span> : null}
        <span
          className="text-[11px] font-semibold ink-muted leading-tight whitespace-nowrap"
          style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)' }}
        >
          {column.name}
        </span>
        <span className="text-[10px] font-semibold tabular-nums ink-muted surface-2 px-1.5 py-0.5 rounded-full leading-none">
          {cardCount}
        </span>
      </button>
    </div>
  );
}

// Two or more collapsed columns share ONE strip, to save width. Each row is a drop target
// with the id of its column, so Board does not need to know about the strip.
function SpineRailRow({ column, onExpand, acceptsDrop, isDragTarget, isLast }: {
  column: SpineColumn; onExpand: () => void; acceptsDrop: boolean; isDragTarget: boolean; isLast: boolean;
}) {
  const cardCount = column.cards.filter(c => !c.isHeader).length;
  const iconName = columnIconName(column.id);
  const { setNodeRef, isOver } = useDroppable({
    id: column.id,
    data: { columnId: column.id, isSpine: true },
    disabled: !acceptsDrop,
  });
  const showOver = acceptsDrop && (isOver || isDragTarget);
  return (
    <div
      ref={setNodeRef}
      // A name of its own: a row looks different from a single strip, and the tests must
      // know which one they measure.
      data-fidelity="column-spine-row"
      // Without min-h-0 the rows do not shrink below their rotated names, and the strip
      // gets too high.
      className={`flex-1 min-h-0 min-w-0 overflow-hidden ${isLast ? '' : 'border-b border-soft'} ${showOver ? 'spine-rail-row-over' : ''} transition-colors`}
    >
      <button
        type="button"
        onClick={onExpand}
        className="spine-hover w-full h-full flex flex-col items-center justify-start py-3 gap-2 transition-colors"
        title={t('column.showTitle', { name: column.name })}
        aria-label={t('column.showAria', { name: column.name })}
      >
        {iconName
          ? <Icon name={iconName} size={14} className="ink-muted" />
          : column.emoji ? <span className="text-base leading-none">{column.emoji}</span> : null}
        <span
          className="text-[11px] font-semibold ink-muted leading-tight whitespace-nowrap overflow-hidden min-h-0"
          style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)' }}
        >
          {column.name}
        </span>
        {/* Pushes the counters to the bottom, so that they line up. */}
        <span className="mt-auto text-[10px] font-semibold tabular-nums ink-muted surface-2 px-1.5 py-0.5 rounded-full leading-none">
          {cardCount}
        </span>
      </button>
    </div>
  );
}

export function SpineRail({ columns, onExpand, acceptsDrop = true, dragTargetColId = null }: {
  columns: SpineColumn[]; onExpand: (columnId: string) => void; acceptsDrop?: boolean; dragTargetColId?: string | null;
}) {
  return (
    <div
      data-fidelity="column-spine-rail"
      className="cols-spine w-[44px] shrink-0 surface rounded-xl border border-soft flex flex-col overflow-hidden"
    >
      {columns.map((col, i) => (
        <SpineRailRow
          key={col.id}
          column={col}
          onExpand={() => onExpand(col.id)}
          acceptsDrop={acceptsDrop}
          isDragTarget={dragTargetColId === col.id}
          isLast={i === columns.length - 1}
        />
      ))}
    </div>
  );
}
