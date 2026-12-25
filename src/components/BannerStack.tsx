import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Icon from './Icon.tsx';
import { t } from '../lib/i18n.ts';

// The banners above the toolbar, the most serious first. With two or more only the first is
// shown, with a row that opens the rest.
//
// Each banner decides itself whether it is shown, from state that the parent does not know.
// The stack therefore counts the children that really are in the DOM, and hides the others
// with CSS (.banner-stack). A hidden banner keeps its state.
export default function BannerStack({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => {
      setCount(el.querySelectorAll(':scope > :not([data-banner-stack-more])').length);
    };
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(el, { childList: true });
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      data-fidelity="banner-stack"
      data-open={open ? '' : undefined}
      className="banner-stack shrink-0 flex flex-col"
    >
      {children}
      {count > 1 && (
        <button
          type="button"
          data-banner-stack-more=""
          data-fidelity="banner-stack-more"
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          className="flex items-center justify-center gap-1 h-6 border-b border-soft surface ink-muted text-[11px] font-medium hover:text-(--ink) hover:bg-(--surface-2)"
        >
          {open ? t('banner.showFewer') : t('common.more', { count: count - 1 })}
          <Icon name="chevron-down" size={12} className={open ? 'rotate-180' : ''} />
        </button>
      )}
    </div>
  );
}
