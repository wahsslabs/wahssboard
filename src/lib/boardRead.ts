// What a failed reading of the board means. Board.tsx reads the file again at intervals.

// Where the server looked for a PLAN.md that is missing, or null for every other error.
export function missingPlanPath(e: any): string | null {
  return e?.body?.code === 'plan-missing' ? e.body.path ?? null : null;
}

// How long a reading is waited for before the next one may start.
export const READ_LIMIT_MS = 30_000;

// One repeated reading at a time. A slow server otherwise gets several, and their answers
// can come in another order: an old board would replace a newer one, and two misses with a
// good reading between them would look like two in a row. `begin` gives null while a reading
// is out. After `limitMs` the next one may start, but a late answer is still used
// (`isNewest`) if no later reading has answered: a server that is always that slow would
// otherwise never update the board. `again` starts one although another is out, and
// replaces it: its answer can be lost when the page has been hidden, and is not used if it
// comes, so that two at once never count as two in a row.
export function oneAtATime(limitMs = READ_LIMIT_MS, now: () => number = Date.now) {
  let out: { at: number } | null = null, count = 0, answered = 0;
  return {
    begin(again = false): { isNewest: () => boolean; end: () => void } | null {
      if (out && !again && now() - out.at < limitMs) return null;
      const mine = out = { at: now() }, n = ++count;
      if (again) answered = n;
      return {
        isNewest: () => { if (n < answered) return false; answered = n; return true; },
        end: () => { if (out === mine) out = null; },
      };
    },
  };
}

// A repeated reading failed. `hasBoard`: there is a board to go on showing. `misses`: how
// many readings in a row have found no file.
//
// The file can be gone for a moment, for example during a git checkout, so a board is only
// replaced by the error page when the next reading does not find the file either. A 500 is
// the server saying that the file cannot be read, and a 403 or 422 that it will not be: the
// board then shows old content, and that must be seen. A network error is silent, the next
// reading tries again.
export function failedRead(e: any, { hasBoard, misses }: { hasBoard: boolean; misses: number }): { misses: number; show: 'page' | 'message' | null } {
  if (missingPlanPath(e) !== null) {
    const now = misses + 1;
    return { misses: now, show: !hasBoard || now > 1 ? 'page' : null };
  }
  if (!e?.status || !e.message) return { misses, show: null };
  if (!hasBoard) return { misses: 0, show: 'page' };
  return { misses: 0, show: [403, 422, 500].includes(e.status) ? 'message' : null };
}
