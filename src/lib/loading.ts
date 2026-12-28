// When the grey placeholders are shown while a board is read, and for how long.

/** A board that is there sooner than this is shown without them, so that nothing flickers. */
export const SHOW_AFTER_MS = 350;
/** Once shown they stay at least this long. */
export const STAY_MS = 200;

/** How much longer they stay when the board has come. `since`: when the loading began. */
export function stayFor(since: number, now: number): number {
  const shown = since + SHOW_AFTER_MS;
  return now < shown ? 0 : Math.max(0, shown + STAY_MS - now);
}

// The placeholders of index.html, which are there before the app. index.html decides when they
// are shown, as the delay of an animation.
const pagePlaceholder = () => document.getElementById('page-placeholder');

/**
 * As if the loading of the first board began SHOW_AFTER_MS before the page shows its placeholders,
 * so that those of the app come at the same time. Null when the app has taken over.
 */
export function pageLoadingSince(): number | null {
  const el = pagePlaceholder();
  if (!el) return null;
  const animation = el.getAnimations?.()[0];
  const began = animation?.startTime;
  if (typeof began !== 'number') return performance.now();
  return began + Number(animation!.effect?.getTiming().delay ?? 0) - SHOW_AFTER_MS;
}

/** The app has something of its own to show. */
export const removePagePlaceholder = () => pagePlaceholder()?.remove();
