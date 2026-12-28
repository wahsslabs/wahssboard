// The board of each project as it was last seen, so that a change of project shows cards at once
// and not an empty page. Kept as long as the page is open.
//
// What is kept can be old. Board.tsx reads the file again right away, and a change made before
// the answer is compared with the file by the server, as in a tab that has been idle.
import { getBoard } from './api.ts';
import { pageLoadingSince, SHOW_AFTER_MS } from './loading.ts';
import type { BoardData } from '../components/Board.tsx';

const kept = new Map<string, BoardData>();

export const keptBoard = (project: string): BoardData | null => kept.get(project) ?? null;

/** null: what was shown is not known to be in the file. */
export function keepBoard(project: string, board: BoardData | null): void {
  if (board) kept.set(project, board);
  else kept.delete(project);
}

// How long the first reading of a board is waited for before another one is made. An answer that
// is lost, for example when a phone changes network, never gives an error.
const AGAIN_AFTER_MS = 8000;
// A reading older than this is not gone on with.
const FRESH_MS = 3000;

// The first readings that have not been answered. `taken`: a board already waits for it.
type Reading = { board: Promise<BoardData>; at: number; taken: boolean; stop: () => void };
const reading = new Map<string, Reading>();

// Replaces the one before, whose answer is then never used. It is also stopped: Chrome lets a second
// request for the same address wait 20 seconds for a first one without an answer.
function read(project: string): Reading {
  reading.get(project)?.stop();
  const stopper = new AbortController();
  const { signal } = stopper;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const board = new Promise<BoardData>((resolve, reject) => {
    let again = false;
    // The first may still be on its way over a slow line, so the one that is there first counts.
    getBoard(project, { signal }).then(resolve, e => { if (!again) reject(e); });
    // `reload` does not wait for the first one, as above.
    timer = setTimeout(() => { again = true; getBoard(project, { signal, cache: 'reload' }).then(resolve, reject); }, AGAIN_AFTER_MS);
  });
  const stop = () => { clearTimeout(timer); stopper.abort(); };
  const mine: Reading = { board, at: performance.now(), taken: false, stop };
  reading.set(project, mine);
  board
    .then(b => { if (reading.get(project) === mine && !kept.has(project)) kept.set(project, b); })
    .catch(() => {})
    .finally(() => { stop(); if (reading.get(project) === mine) reading.delete(project); });
  return mine;
}

// The reading that readAhead has just begun for the board that is to be shown now.
function begun(project: string): Reading | null {
  const r = reading.get(project);
  return r && !r.taken && performance.now() - r.at < FRESH_MS ? r : null;
}

/**
 * The first board of a project. Goes on with the reading of readAhead: two at a time would share
 * the line, and the board would take twice as long.
 */
export function firstBoard(project: string): Promise<BoardData> {
  const r = begun(project) ?? read(project);
  r.taken = true;
  return r.board;
}

/** When the loading of a project that is to be shown now began (performance.now). */
export const loadingSince = (project: string): number =>
  pageLoadingSince() ?? begun(project)?.at ?? performance.now();

/**
 * Reads the board of a project that has not been shown yet, while the one before stays. After
 * a moment it is left to Board.tsx, which shows that it loads. Never fails: Board.tsx tells why.
 */
export async function readAhead(project: string): Promise<void> {
  if (kept.has(project)) return;
  await Promise.race([
    read(project).board.catch(() => {}),
    new Promise(r => setTimeout(r, SHOW_AFTER_MS)),
  ]);
}
