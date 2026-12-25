// The key of a card in localStorage, for drafts (drafts.ts) and row fields (rowStore.ts).
// It has the project, since two projects can have a card with the same id.
export const cardKey = (project: string, cardId: string) => `${encodeURIComponent(project)}:${cardId}`;

// What was stored before the project was in the key is moved the first time it is asked for.
// Nothing tells which project it came from, so the first one that asks gets it. Only a card
// on the board is asked for, so the project has a card with that id.
export function readStored(prefix: string, key: string): string | null {
  const stored = localStorage.getItem(prefix + key);
  const at = key.indexOf(':');
  if (stored !== null || at < 0) return stored;
  const old = prefix + key.slice(at + 1), value = localStorage.getItem(old);
  if (value === null) return null;
  localStorage.setItem(prefix + key, value);
  localStorage.removeItem(old);
  return value;
}
