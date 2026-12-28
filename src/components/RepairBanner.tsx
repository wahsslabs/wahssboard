import { useState } from 'react';
import Icon from './Icon.tsx';
import { getRepair, repairIds } from '../lib/api.ts';
import { t, tn, rich, type Key } from '../lib/i18n.ts';

// Shown when cards or headings have an id that is missing, broken or used twice, usually
// after an edit by hand. The banner OFFERS a repair and never does it by itself: the first
// click shows what would change, the second writes. Errors in the structure are not shown
// here, since they are never repaired automatically.
//
// On the board the button is off while a card is open in the panel. The panel shows the same
// banner below an error that a repair solves, with its lock (`lockId`), and then goes on with the
// card under its new id.

const KIND_LABELS: Record<string, Key> = { missing: 'repair.missing', empty: 'repair.empty', malformed: 'repair.malformed', duplicate: 'repair.duplicate' };

// The answer from GET /api/repair/:project.
type RepairReport = {
  mtime: number; ok: boolean; errors: string[];
  changes: { oldId: string; isHeader: boolean; title: string; column: string; kind: string }[];
};

export default function RepairBanner({ projectName, idIssues, panelOpen = false, lockId, onRepaired }: {
  projectName: string; idIssues: number; panelOpen?: boolean; lockId?: () => string | null;
  onRepaired: (changes: { oldId: string; newId: string }[]) => void;
}) {
  // Closed for exactly this number: if it changes the banner comes back.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [report, setReport] = useState<RepairReport | null>(null);   // the result of the dry run
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!idIssues || dismissedAt === idIssues) return null;

  async function show() {
    setBusy(true); setError(null);
    try { setReport(await getRepair(projectName)); } catch (e: any) { setError(e.message); }
    setBusy(false);
  }
  async function fix() {
    setBusy(true); setError(null);
    try {
      const { changes } = await repairIds(projectName, report!.mtime, lockId?.());
      setReport(null);
      onRepaired(changes);
    } catch (e: any) {
      // 409: the file has changed since the dry run.
      if (e.status === 409) { setReport(null); setError(t('repair.changedSince')); }
      else setError(e.message);
    }
    setBusy(false);
  }

  const btn = 'banner-btn';
  return (
    <div
      role="status"
      data-fidelity="repair-banner"
      className="shrink-0 box-border min-h-10 px-4 py-2 text-[12px] leading-[1.4] surface-2 border-b border-soft flex flex-col justify-center gap-1.5"
    >
      <div className="flex items-center gap-2">
        <Icon name="alert-triangle" size={13} className="shrink-0 text-(--prio-medium)" />
        <span className="min-w-0 flex-1">
          {tn('repair.summary', report?.changes.length || idIssues)}
        </span>
        {!report && (
          <button type="button" className={btn} disabled={busy} onClick={show}>
            {t('repair.show')}
          </button>
        )}
        {report && report.changes.length > 0 && (
          <button
            type="button"
            className={btn}
            disabled={busy || panelOpen || !report.ok}
            title={panelOpen ? t('repair.panelOpenTitle') : undefined}
            onClick={fix}
          >
            {tn('repair.apply', report.changes.length)}
          </button>
        )}
        <button
          type="button"
          onClick={() => { setDismissedAt(idIssues); setReport(null); setError(null); }}
          className="shrink-0 p-0.5 rounded-sm ink-muted hover:bg-(--surface-2)"
          aria-label={t('common.close')}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
      {report && (
        <ul className="ink-muted pl-5 list-disc" data-fidelity="repair-banner-list">
          {report.changes.map(ch => (
            <li key={ch.oldId}>
              {rich(ch.isHeader ? 'repair.header' : 'repair.card', {
                title: <strong className="font-semibold">{ch.title}</strong>,
                column: ch.column,
                problem: KIND_LABELS[ch.kind] ? t(KIND_LABELS[ch.kind]) : ch.kind,
              })}
            </li>
          ))}
          {!report.ok && <li>{t('repair.checksFailed', { errors: report.errors.join('; ') })}</li>}
        </ul>
      )}
      {error && <div className="text-(--prio-high)">{error}</div>}
    </div>
  );
}
