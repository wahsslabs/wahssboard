// The history of the cards: who created, changed, moved, archived or deleted them.
// One JSON line per event, for all projects, in Wahssboard's own state folder.
//
// Not in PLAN.md: the parser and the writer must leave that file byte for byte as it
// was. Not in the folder of the project either: Wahssboard only writes the plan and
// the archive there.
//
// The log is about the cards that are on the board. When a card is archived or
// deleted its lines are removed, except the last one, which is kept for a while.

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { CARD_HISTORY_PATH as DEFAULT_LOG_PATH } from './paths.ts';

// Who writes, from the X-Wahss-Client header:
//
//   - 'cli' becomes 'code': the CLI, and the MCP server when its host is Claude Code.
//     It is about WHO writes, not how.
//   - 'terminal': a comment that a person wrote with the CLI.
//   - 'chat': the MCP server in any other host.
//   - 'cowork': an agent that uses the REST API without the MCP server.
//
// Anything else, also no header, becomes 'me', the person at the board. So a new
// client that writes on its own must be added here, or its changes cannot be told
// from the person's own.
//
// This is the only list of such clients, and `writerFromReq` the only lookup. Define
// any other question about the client BY it, as `isAgentClient` in index.ts: a second
// lookup, even in the same list, can come to another answer.
export const CLIENT_WRITERS: Readonly<Record<string, string>> = Object.freeze({
  cli: 'code',
  terminal: 'terminal',
  chat: 'chat',
  cowork: 'cowork',
});

/** What writerFromReq reads from a request. */
export type ReqLike = { headers: import('node:http').IncomingHttpHeaders; };
/** A line in the log. The other fields depend on the event. */
export type HistoryRow = { ts: string; project?: string; cardId?: string; action?: string;[key: string]: unknown; };
export function writerFromReq(req: ReqLike | null | undefined): string {
  const client = req?.headers?.['x-wahss-client'];
  return typeof client === 'string' && Object.hasOwn(CLIENT_WRITERS, client) ? CLIENT_WRITERS[client] : 'me';
}

// An error is only a warning: the log must NEVER make a real write fail.
export function appendEvent(event: Record<string, unknown>, logPath = DEFAULT_LOG_PATH): HistoryRow | null {
  try {
    const row = { ts: new Date().toISOString(), ...event };
    ensureDir(logPath);
    appendFileSync(logPath, JSON.stringify(row) + '\n', 'utf8');
    return row;
  } catch (e) {
    console.warn('[card-history] could not write an event:', e.message);
    return null;
  }
}

// Removes the lines of a card that was archived or deleted. A temporary file and a
// rename, so that a crash does not leave a broken log. Errors as in appendEvent.
//
// Only the EXACT id. Following links from old ids would reach lines of ANOTHER card
// when an id has been reused. Ids do not change, so there is nothing to follow.
export function purgeCard(project: string, cardId: string, logPath = DEFAULT_LOG_PATH): number {
  try {
    if (!existsSync(logPath)) return 0;
    const raw = readFileSync(logPath, 'utf8');
    const lines = raw.split('\n');
    const rows = [];
    const brokenLines = [];
    for (const line of lines) {
      if (line.trim() === '') continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        // A broken line is kept rather than lost.
        brokenLines.push(line);
      }
    }

    const now = Date.now();
    const kept = [];
    let removed = 0;
    for (const obj of rows) {
      const isThisCard = obj.project === project && obj.cardId === cardId;
      // The last line of any card is also removed here when it is too old, since the whole
      // file is rewritten anyway.
      const purgeNonTerminalOfCard = isThisCard && !isTerminalRow(obj);
      const purgeExpiredTerminal = isExpiredTerminal(obj, now);
      if (purgeNonTerminalOfCard || purgeExpiredTerminal) {
        removed++;
        continue;
      }
      kept.push(JSON.stringify(obj));
    }
    kept.push(...brokenLines);
    const out = kept.length ? kept.join('\n') + '\n' : '';
    const tmp = logPath + '.tmp';
    ensureDir(logPath);
    writeFileSync(tmp, out, 'utf8');
    renameSync(tmp, logPath);
    return removed;
  } catch (e) {
    console.warn('[card-history] could not remove a card:', e.message);
    return 0;
  }
}

// Gives the lines of a project their cards' new ids, when a repair gives a card
// without an Id a new one. The history then follows the card.
//
// ONE translation per line, never a chain: with reused ids a chain can reach the
// lines of another card.
//
// Only the lines of the LIVING card are changed, those after the last archive or
// delete with the same id. A derived id can have belonged to an earlier card, and
// with its lines the history would say that the living card was archived. The log is
// only appended to, so the order of the lines is the order in time.
//
// The error is returned, unlike in appendEvent: the caller has just written PLAN.md
// and must be able to say that the history did NOT follow.
export function translateCardIds(project: string, mapping: Map<string, string>, logPath = DEFAULT_LOG_PATH): { translated: number; error?: string; } {
  try {
    if (!existsSync(logPath) || mapping.size === 0) return { translated: 0 };
    const lines = readFileSync(logPath, 'utf8').split('\n').filter(l => l.trim() !== '');
    const parsed = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }); // broken line: null, and kept as it is
    const lastTerminal = new Map(); // old id → index of the last line that archived or deleted it
    parsed.forEach((obj, i) => {
      if (obj && obj.project === project && mapping.has(obj.cardId) && isTerminalRow(obj)) lastTerminal.set(obj.cardId, i);
    });
    let translated = 0;
    const out = [];
    for (const [i, line] of lines.entries()) {
      const obj = parsed[i];
      if (obj && obj.project === project && mapping.has(obj.cardId) && i > (lastTerminal.get(obj.cardId) ?? -1)) {
        obj.cardId = mapping.get(obj.cardId);
        translated++;
        out.push(JSON.stringify(obj));
      } else {
        out.push(line);
      }
    }
    if (translated === 0) return { translated: 0 };
    const tmp = logPath + '.tmp';
    writeFileSync(tmp, out.join('\n') + '\n', 'utf8');
    renameSync(tmp, logPath);
    return { translated };
  } catch (e) {
    console.warn('[card-history] could not translate an id:', e.message);
    return { translated: 0, error: e.message };
  }
}

// The events after which a card is no longer on the board. They answer "did somebody
// else remove this card?", so they survive purgeCard for this long.
export const TERMINAL_ACTIONS = new Set(['archive', 'delete']);
export const TERMINAL_RETENTION_DAYS = 30;
const TERMINAL_RETENTION_MS = TERMINAL_RETENTION_DAYS * 24 * 60 * 60 * 1000;

function isTerminalRow(row: any) {
  return TERMINAL_ACTIONS.has(row?.action);
}

function isExpiredTerminal(row: any, now: number) {
  if (!isTerminalRow(row)) return false;
  const ts = Date.parse(row.ts);
  if (Number.isNaN(ts)) return false; // broken time: keep it rather than guess
  return now - ts > TERMINAL_RETENTION_MS;
}

// Which cards changed column, for PUT /api/board, which sends the whole layout and
// not a move. A new order within a column, and section headings, are not moves.
export function diffColumnMoves(oldColumns: { id: string; cards?: { id: string; title?: string; isHeader?: boolean; }[]; }[] | null | undefined, newColumns: { id: string; cards?: { id: string; }[]; }[] | null | undefined): { cardId: string; title: string | undefined; from: string; to: string; }[] {
  const old = new Map();
  for (const c of oldColumns || []) {
    for (const card of c.cards || []) {
      old.set(card.id, { colId: c.id, title: card.title, isHeader: card.isHeader });
    }
  }
  const moves = [];
  for (const col of newColumns || []) {
    for (const card of col.cards || []) {
      const prev = old.get(card.id);
      if (!prev || prev.isHeader) continue;
      if (prev.colId !== col.id) {
        moves.push({ cardId: card.id, title: prev.title, from: prev.colId, to: col.id });
      }
    }
  }
  return moves;
}

export function readEvents(logPath = DEFAULT_LOG_PATH) {
  if (!existsSync(logPath)) return [];
  const raw = readFileSync(logPath, 'utf8');
  return raw
    .split('\n')
    .filter(l => l.trim() !== '')
    .map(l => {
      try { return JSON.parse(l); } catch { return null; }
    })
    .filter(Boolean);
}

// "Which cards disappeared?" for a project, after a time if one is given. Shared by
// `wahss history` and the board, so that both see the same.
export function readTerminalEvents({ project, sinceIso, logPath = DEFAULT_LOG_PATH }: { project?: string; sinceIso?: string; logPath?: string; } = {}) {
  const sinceMs = sinceIso ? Date.parse(sinceIso) : null;
  return readEvents(logPath).filter(e => {
    if (!isTerminalRow(e)) return false;
    if (project && e.project !== project) return false;
    if (sinceMs !== null && !Number.isNaN(sinceMs)) {
      const ts = Date.parse(e.ts);
      if (Number.isNaN(ts) || ts < sinceMs) return false;
    }
    return true;
  });
}

// The last hours, for /api/board. UTC is right here since it is a moment and not a
// date. The function is in this module so that the write path makes UTC times in one
// place only (UTC_ALLOWLIST in server/unit-test.ts).
export function recentTerminalEvents(project: string, { hours = 24, logPath = DEFAULT_LOG_PATH }: { hours?: number; logPath?: string; } = {}) {
  const sinceIso = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  return readTerminalEvents({ project, sinceIso, logPath });
}

function ensureDir(logPath: string) {
  const dir = dirname(logPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

export { DEFAULT_LOG_PATH };
