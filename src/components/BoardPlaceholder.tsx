import { useEffect, useLayoutEffect, useState } from 'react';
import { t } from '../lib/i18n.ts';
import { SHOW_AFTER_MS } from '../lib/loading.ts';

// The number of lines of text on each grey card, column by column. index.html has the same
// columns for the time before the app (tools/browser-e2e/loading.ts compares them).
const COLUMNS = [[2, 1, 2, 1, 2], [1, 2, 1], [2, 1, 1, 2], [1, 2], [2, 1, 1, 2, 1]];

// Grey columns and cards while the board is read. `since`: when the loading began.
export default function BoardPlaceholder({ project, since }: { project: string; since: number }) {
  const [shown, setShown] = useState(false);
  // Before the paint: when the time is already up there must be no empty page in between.
  useLayoutEffect(() => {
    const left = since + SHOW_AFTER_MS - performance.now();
    if (left <= 0) { setShown(true); return undefined; }
    const timer = setTimeout(() => setShown(true), left);
    return () => clearTimeout(timer);
  }, [since]);
  // A screen reader only reads a text that comes into a region that is already there.
  const [said, setSaid] = useState(false);
  useEffect(() => {
    if (!shown) return undefined;
    const timer = setTimeout(() => setSaid(true), 50);
    return () => clearTimeout(timer);
  }, [shown]);

  return (
    <>
      <div role="status" className="sr-only">{said && t('board.loading', { project })}</div>
      {shown && (
        <div data-fidelity="board-placeholder" className="ph-board" aria-hidden="true">
          <div className="ph-toolbar" />
          <div className="ph-columns">
            {COLUMNS.map((cards, i) => (
              <div key={i} className="ph-column">
                <div className="ph-head"><i /></div>
                {cards.map((lines, j) => (
                  <div key={j} className="ph-card">{Array.from({ length: lines + 1 }, (_, k) => <i key={k} />)}</div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
