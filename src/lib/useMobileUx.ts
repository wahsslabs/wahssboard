import { useSyncExternalStore } from 'react';

// The HEADER and the project menu choose their mobile form by the kind of pointer, not by
// width: a touch screen, a tablet too, gets the project switcher instead of the tab row,
// and menus as sheets.
//
// The toolbar (BoardToolbar.tsx) chooses by WIDTH instead, on purpose: the question there
// is whether the search field fits in the row. Pure styling can use Tailwind's
// `pointer-coarse:` instead of this hook.
export const MOBILE_UX_QUERY = '(pointer: coarse)';

function subscribe(onChange: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mq = window.matchMedia(MOBILE_UX_QUERY);
  // The pointer can change, for example when a mouse is connected to a tablet.
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

function getSnapshot() {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(MOBILE_UX_QUERY).matches;
}

export function useMobileUx() {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
