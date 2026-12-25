// How many cards Done keeps before the server moves the oldest to the archive. One value
// for all projects, stored as `doneKeep` in the server's ui-state.
//
// It decides what gets archived, so it is NOT cached in localStorage and never sent
// together with the other settings. An old cache on one device could otherwise lower the
// limit and archive cards in every project. It is only sent when the user picks a value.
//
// The choices must be the same as DONE_KEEP_CHOICES in server/board-rules.ts.
// server/client-state-test.ts compares them.
export const DONE_KEEP_CHOICES = [5, 10, 20, 50];
export const DONE_KEEP_DEFAULT = 10;

export function normalizeDoneKeep(value: unknown): number {
  return DONE_KEEP_CHOICES.includes(value as number) ? value as number : DONE_KEEP_DEFAULT;
}
