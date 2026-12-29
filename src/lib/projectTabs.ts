// The rules of the tab row: which projects have a tab, in which order, and which project is
// open when the chosen one cannot be shown. App.tsx owns the state.
//
// A project is PINNED when it has a tab of its own. What is stored is the opposite, the
// UNPINNED projects, under the key `hiddenProjects`. The name is old and kept on purpose:
// open tabs with older code read the same key.
//
// An unpinned project can still be opened, from the project menu or a link. It is then
// shown in the plus tab until another project is opened or it is pinned.

// The projects in the user's order. A project missing in `order` goes last, and a name that
// is no longer in the config is left out.
export function orderProjects<P extends { name: string }>(projects: P[], order: string[]): P[] {
  if (projects.length === 0) return projects;
  const byName = new Map(projects.map(p => [p.name, p]));
  const ordered = order.filter(n => byName.has(n));
  const seen = new Set(ordered);
  const missing = projects.filter(p => !seen.has(p.name)).map(p => p.name);
  return [...ordered, ...missing].map(n => byName.get(n)!);
}

export function isPinned(hidden: Set<string>, name: string): boolean {
  return !hidden.has(name);
}

// Pins a project. Its tab goes FIRST, next to the plus tab it was pinned from. `order` may
// be empty: the other projects then follow in the order of the config. The arguments are
// not changed.
export function pin(order: string[], hidden: Iterable<string>, name: string) {
  const nextHidden = new Set<string>(hidden);
  nextHidden.delete(name);
  return { order: [name, ...order.filter(n => n !== name)], hidden: nextHidden };
}

// Unpins a project. Its place in the order stays. Returns the SAME set when it already is
// unpinned, so that the caller can see that there is nothing to write.
export function unpin(hidden: Set<string>, name: string): Set<string> {
  if (hidden.has(name)) return hidden;
  const next = new Set<string>(hidden);
  next.add(name);
  return next;
}

// Which project is open. `sorted` comes from orderProjects.
//
// The chosen project stays as long as it is in the config and its PLAN.md exists, pinned or
// NOT: unpinning the open project does not move the user, and a link to an unpinned project
// opens it. Otherwise the first pinned project that exists on disk, then the first that
// exists at all, then null.
//
// `fileMissing`: the chosen project is in the config but its file is not there right now
// (in the middle of a git checkout). The caller must NOT overwrite the memory of the last
// chosen project, since the file comes back.
export function resolveCurrent(current: string | null | undefined, sorted: { name: string; exists?: boolean }[], hidden: Set<string>): { next: string | null; fileMissing: boolean } {
  const entry = current ? sorted.find(p => p.name === current) : null;
  if (entry && entry.exists) return { next: current!, fileMissing: false };
  const existing = sorted.filter(p => p.exists);
  const fallback = existing.find(p => !hidden.has(p.name)) || existing[0] || null;
  return { next: fallback ? fallback.name : null, fileMissing: Boolean(entry) && !entry!.exists };
}

// Which project App shows. `opened` is the project whose file has been there while it was
// open: if the file goes away for a moment the user stays there, and Board tells if it does
// not come back. If no file exists at all the chosen project is shown, or the first, so
// that the board says what is missing.
//
// `keepMemory`: do not store `target` as the last project, see `fileMissing` above.
export function projectToShow(current: string | null, sorted: { name: string; exists?: boolean }[], hidden: Set<string>, opened: string | null): { target: string; keepMemory: boolean } {
  const { next, fileMissing } = resolveCurrent(current, sorted, hidden);
  if (fileMissing && opened === current) return { target: current!, keepMemory: true };
  const target = next ?? (sorted.some(p => p.name === current) ? current! : sorted[0].name);
  return { target, keepMemory: fileMissing };
}

// The open project is in the address, so that a reload keeps it and it can be linked to:
// `#project=Name`.
export const HASH_PREFIX = '#project=';

export function projectInHash(hash: string): string | null {
  if (!hash.startsWith(HASH_PREFIX)) return null;
  const text = hash.slice(HASH_PREFIX.length);
  let name = text;
  // An address typed by hand can have a % that encodes nothing. It is then taken as it is.
  try { name = decodeURIComponent(text); } catch { /* not encoded */ }
  // `overview` was a view that no longer exists.
  return !name || name === 'overview' ? null : name;
}

// The project menu has a search field from this many projects. It counts projects and not
// pixels, so that the field does not come and go with the window.
export const SEARCH_FROM = 13;

function simplify(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

// The project menu, in the order of the language: Ö is last in Swedish and an O in German.
export function sortProjects<P extends { name: string }>(projects: P[], localeTag: string): P[] {
  return [...projects].sort((a, b) => a.name.localeCompare(b.name, localeTag));
}

// Matches part of the name, without regard to case and accents ("ko" finds "Körschema").
export function searchProjects<P extends { name: string }>(projects: P[], query: string): P[] {
  const wanted = simplify(query.trim());
  return wanted ? projects.filter(p => simplify(p.name).includes(wanted)) : projects;
}

// The two groups of the project menu: the pinned projects and the others as they come in
// `sorted`. The pinned ones have the order of the tabs. On a touch screen, where no tabs are
// seen, `newestLast` turns it round: a new one lands next to the others.
export function groupProjects<P extends { name: string }>(sorted: P[], order: string[], hidden: Set<string>, newestLast: boolean): { pinned: P[]; others: P[] } {
  const pinned = sorted.filter(p => isPinned(hidden, p.name)).sort((a, b) => (order.indexOf(a.name) - order.indexOf(b.name)) * (newestLast ? -1 : 1));
  const others = sorted.filter(p => !isPinned(hidden, p.name));
  return { pinned, others };
}

// How many tabs are cut off or outside the visible part of the row.
//   tabs   the places of the tabs, from the edge of the row's content
//   left   how far the row is scrolled
//   width  the visible width
//   spare  the width that is free if the "+N more" button goes away (0 when it is not shown).
//          If all tabs fit then, the answer is zero. Otherwise the button would stay only
//          because it takes up room itself.
export function countHiddenTabs(tabs: { left: number; width: number }[], { left, width, spare = 0 }: { left: number; width: number; spare?: number }): number {
  const end = Math.max(0, ...tabs.map(t => t.left + t.width));
  // One pixel of tolerance, since the browser rounds the places.
  if (end <= width + spare + 1) return 0;
  return tabs.filter(t => t.left < left - 1 || t.left + t.width > left + width + 1).length;
}

// How far to scroll for the whole tab to be seen, moving as little as possible.
export function revealTab(tab: { left: number; width: number }, { left, width }: { left: number; width: number }): number {
  if (tab.left < left || tab.width > width) return tab.left;
  return Math.max(left, tab.left + tab.width - width);
}
