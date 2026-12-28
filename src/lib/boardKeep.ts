// The board of each project as it was last seen, so that a change of project shows cards at once
// and not an empty page. Kept as long as the page is open.
//
// What is kept can be old. Board.tsx reads the file again right away, and a change made before
// the answer is compared with the file by the server, as in a tab that has been idle.
import { getBoard } from './api.ts';
import type { BoardData } from '../components/Board.tsx';

const kept = new Map<string, BoardData>();

export const keptBoard = (project: string): BoardData | null => kept.get(project) ?? null;

/** null: what was shown is not known to be in the file. */
export function keepBoard(project: string, board: BoardData | null): void {
  if (board) kept.set(project, board);
  else kept.delete(project);
}

// How long a change of project waits for the first board. After that the page says that it loads.
const WAIT_MS = 400;

/** Reads the board of a project that has not been shown yet. Never fails: Board.tsx tells why. */
export async function readAhead(project: string): Promise<void> {
  if (kept.has(project)) return;
  const reading = getBoard(project).then(b => { if (!kept.has(project)) kept.set(project, b); }).catch(() => {});
  await Promise.race([reading, new Promise(r => setTimeout(r, WAIT_MS))]);
}
