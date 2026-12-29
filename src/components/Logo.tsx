/** The mark of Wahssboard, in the accent color of the theme. The same shape as public/logo-mark.svg. */
export default function Logo({ size, className = '' }: { size: number; className?: string; }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden="true" className={`shrink-0 ${className}`} style={{ color: 'var(--accent)' }}>
      <g fill="currentColor">
        <rect x="2" y="4" width="4" height="24" rx="1" />
        <rect x="8" y="20" width="4" height="8" rx="1" />
        <rect x="14" y="10" width="4" height="18" rx="1" />
        <rect x="20" y="20" width="4" height="8" rx="1" />
        <rect x="26" y="4" width="4" height="24" rx="1" />
      </g>
    </svg>
  );
}
