import { useState } from 'react';
import Icon from './Icon.tsx';
import { useAgentNames } from '../lib/useAgentNames.ts';
import {
  readDismissed, dismissIds, visibleFailures, writerLabel, describeOps, failureReason,
} from '../lib/queueBanner.ts';
import { t, locale } from '../lib/i18n.ts';
import { serverError } from '../lib/serverText.ts';

// An agent can queue a write while a commit hook pauses the project. If it then fails,
// because the pause ran out, the server was restarted or the card was locked, it is never
// done, and this banner is the only place that says so. Only failed and unknown entries are
// shown: one that waits is shown in the toolbar.
//
// Closing is per entry and device.

// From GET /api/board.
export default function QueueBanner({ queue, columns }: { queue: any; columns: { cards?: { id: string; title: string }[] }[] | null | undefined }) {
  const agentNames = useAgentNames();
  const [dismissed, setDismissed] = useState(readDismissed);
  const items = visibleFailures(queue, dismissed);
  if (items.length === 0) return null;

  const titleOf = (id: string) => {
    for (const col of columns || []) {
      const c = (col.cards || []).find(x => x.id === id);
      if (c) return c.title;
    }
    return null;
  };
  const close = (ids: string[]) => setDismissed(prev => dismissIds(prev, ids));
  const clockTime = (ms: number) => (ms ? new Date(ms).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) : '');

  return (
    <div
      role="status"
      data-fidelity="queue-banner"
      className="shrink-0 box-border min-h-10 max-h-[30vh] overflow-y-auto px-4 py-2 text-[12px] leading-[1.4] surface-2 border-b border-soft flex flex-col gap-1.5"
    >
      {items.map(e => (
        <div key={e.queueId} data-fidelity="queue-banner-item" data-status={e.status} className="flex items-start gap-2">
          <Icon name="alert-triangle" size={13} className="shrink-0 mt-0.5 text-(--prio-medium)" />
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <div>
              <strong className="font-semibold">{writerLabel(e.writer, agentNames)}</strong>
              {' – '}
              {describeOps(e.ops, titleOf)}
              {e.finishedAt ? <span className="ink-muted"> · {clockTime(e.finishedAt)}</span> : null}
            </div>
            <div className="ink-muted" title={serverError(e.error) || undefined}>{failureReason(e)}</div>
          </div>
          <button
            type="button"
            onClick={() => close([e.queueId])}
            data-fidelity="queue-banner-dismiss"
            className="shrink-0 p-0.5 rounded-sm ink-muted hover:bg-(--surface-2)"
            aria-label={t('common.close')}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
      {items.length > 1 && (
        <button
          type="button"
          onClick={() => close(items.map(e => e.queueId))}
          data-fidelity="queue-banner-dismiss-all"
          className="self-start ink-muted underline decoration-dotted"
        >
          {t('queue.dismissAll', { count: items.length })}
        </button>
      )}
    </div>
  );
}
