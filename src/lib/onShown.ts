// Calls back when the page is shown again: another tab was in front, the phone was locked,
// or the browser took the page back from its memory. The timers of a hidden page are slow
// or stopped, so what it shows can be old. Returns a cleanup.
export function onShown(cb: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  const visible = () => { if (document.visibilityState === 'visible') cb(); };
  const restored = (e: PageTransitionEvent) => { if (e.persisted) cb(); };
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('pageshow', restored);
  return () => {
    document.removeEventListener('visibilitychange', visible);
    window.removeEventListener('pageshow', restored);
  };
}
