import Icon from './Icon.tsx';
import { t } from '../lib/i18n.ts';

// How many of the card's checklist items are done, "2/5". Nothing for a card without items.
export default function ChecklistCount({ items, className = '' }: { items: ReadonlyArray<{ done: boolean; }> | undefined; className?: string; }) {
  if (!items?.length) return null;
  const done = items.filter(item => item.done).length;
  return (
    <span
      data-fidelity="card-checklist"
      className={`inline-flex items-center gap-1 tabular-nums ${className}`}
      title={t('card.checklistTitle', { done, total: items.length })}
    >
      <Icon name="check-square" size={11} stroke={2} /> {done}/{items.length}
    </span>
  );
}
