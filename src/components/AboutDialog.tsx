// What the program is: version, license and where to read more. The name is always Wahssboard,
// also when the board has been given another name in the settings. Nothing is fetched when it
// opens, and the license can be read without a network.
import { useEffect, useRef, type KeyboardEvent } from 'react';
import Logo from './Logo.tsx';
import Sheet from './Sheet.tsx';
import { t } from '../lib/i18n.ts';

// From package.json and LICENSE, filled in by the build (vite.config.js).
declare const __PROGRAM__: { version: string; repo: string; license: string; };

// The file has short lines. Here the paragraphs follow the width of the dialog.
const license = __PROGRAM__.license.trim().replace(/([^\n])\n(?=[^\n])/g, '$1 ');

const LINKS = [
  { label: 'wahssboard.dev', href: 'https://wahssboard.dev/' },
  { label: 'GitHub', href: __PROGRAM__.repo },
  { label: 'Wahss Labs', href: 'https://wahsslabs.se/' },
];

export default function AboutDialog({ onClose }: { onClose: () => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeRef.current?.focus({ preventScroll: true }); }, []);
  // Esc belongs to the dialog, not to what is under it.
  useEffect(() => {
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  // Tab stays in the dialog.
  function onTab(e: KeyboardEvent) {
    if (e.key !== 'Tab') return;
    const els = [...(boxRef.current?.querySelectorAll<HTMLElement>('a, summary, pre, button') ?? [])].filter(el => el.checkVisibility());
    const [first, last] = [els[0], els[els.length - 1]];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  return (
    <Sheet role="dialog" label={t('about.title')} maxWidth={460} onClose={onClose} fidelity="about-dialog">
      <div ref={boxRef} onKeyDown={onTab} className="min-h-0 overflow-y-auto">
        <div className="px-3.5 py-2.5 text-[13px] font-semibold border-b border-soft">{t('about.title')}</div>
        <div className="px-3.5 pt-3.5 pb-1 flex flex-col gap-3 text-[13px]">
          <div className="flex items-center gap-2.5">
            <Logo size={28} />
            <div>
              <div className="text-base font-semibold">Wahssboard</div>
              <div data-fidelity="about-version" className="ink-muted">{t('about.version', { version: __PROGRAM__.version })}</div>
            </div>
          </div>
          <p>{t('about.license')} <span className="ink-muted">{t('about.asIs')}</span></p>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {LINKS.map(l => (
              <li key={l.href}><a className="about-link" href={l.href} target="_blank" rel="noreferrer">{l.label}</a></li>
            ))}
          </ul>
          <details>
            <summary className="py-1 cursor-pointer">{t('about.showLicense')}</summary>
            <pre lang="en" tabIndex={0} aria-label={t('about.showLicense')} className="mt-1 p-3 max-h-[35dvh] overflow-auto surface-2 rounded-sm text-[11px] whitespace-pre-wrap">{license}</pre>
          </details>
        </div>
        <div className="flex justify-end px-3.5 pt-3 pb-3.5">
          <button ref={closeRef} type="button" onClick={onClose} className="px-3 py-1.5 text-sm rounded-md surface-2 border border-soft hover:opacity-80">
            {t('common.close')}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
