// Relative, so that the board works both at "/" and behind a proxy with a path prefix,
// without knowing the prefix.
import type { Member } from '../../server/team.ts';
import type { OpenCards, TeamOp } from './team.ts';
import { t } from './i18n.ts';
import { serverError, serverText } from './serverText.ts';

const BASE = 'api';

// Write pause: while a project's commit hook runs, the server answers every write with 423
// and `pause`. A paused write WAITS, it has not failed: it is tried again for as long as
// the pause lasts, since a hook can take minutes. The server ends the pause itself; the cap
// here only guards against a server that never does. A locked card (423 without `pause`),
// 409 and server errors go straight to the caller, except for a 409 with a hook, see
// fetchJson.
//
// While one write waits, later writes to the same project are queued, so that they reach
// the server in the order they were made. A queued write carries an mtime from BEFORE our
// own waiting write, and would get a false 409 from it. It may therefore borrow the mtime
// of our latest write.
//
// A write to something that already exists, above all a CARD, may only borrow when that
// mtime provably covers nobody else's change (`withOwnMtime`). The proof is a chain: the
// server accepted a write's mtime, so nobody had written since it was read, and the mtime
// in the answer covers only that reading plus our own write (`OwnMtime.from`). A write
// borrows if its own mtime is in the chain. Otherwise it gets its 409, and a card write
// then compares its fields with a fresh reading (`onConflict`). The chain is broken by any
// write that
// - carries no mtime (archive, delete, a checklist item, a comment, a name), since it goes through
//   on top of whatever others have written, or
// - carries a newer reading than the card write does (a retry after 409, a move from the
//   panel, a repair). Borrowing without the proof writes over an agent's text and answers
//   200.
//
// The chain is the default, so a new kind of write needs no entry anywhere. The exception
// is `ALWAYS_BORROWS`: new cards, headings and columns. They write no existing text, and
// would otherwise fail visibly during a commit.
//
// A drop on the board never borrows. It sends the order of ALL cards, and would put back
// every card that an earlier write in the queue has moved. It gets its 409 and is placed on
// a fresh board (dropAgain.ts).
const pauseTiming = { pollMs: 2000, capMs: 31 * 60 * 1000 };
const waitingByProject = new Map<string, number>(); // project → number of waiting writes
const pauseListeners = new Set<(project: string, waiting: boolean) => void>();
// The write queue of a project: the tail the next write waits for, the number in the queue,
// whether a paused write has been seen, and our own latest mtime during the pause.
type WriteQueue = { tail: Promise<unknown>; pending: number; paused: boolean; own: OwnMtime | null };
// `to` is the mtime in the answer, `from` the readings it adds only our own writes to.
type OwnMtime = { from: Set<number>; to: number };
type FetchOpts = RequestInit & { body?: string };
const writeQueues = new Map<string, WriteQueue>();

// For tests, which cannot wait for minutes.
export function __setPauseTimingForTest(t: Partial<typeof pauseTiming>) { Object.assign(pauseTiming, t); }
export function __pauseTimingForTest() { return { ...pauseTiming }; }
// Like a tab that reloads: the queues disappear with the page.
export function __resetQueuesForTest() { writeQueues.clear(); waitingByProject.clear(); }

/** @returns removes the listener */
export function subscribePauseWait(cb: (project: string, waiting: boolean) => void): () => void {
  pauseListeners.add(cb);
  return () => pauseListeners.delete(cb);
}
export function isWaitingForPause(project: string): boolean {
  return (waitingByProject.get(project) || 0) > 0;
}
function setWaiting(project: string, delta: number) {
  const n = Math.max(0, (waitingByProject.get(project) || 0) + delta);
  waitingByProject.set(project, n);
  for (const cb of pauseListeners) { try { cb(project, n > 0); } catch { /* a failing listener does not stop the write */ } }
}

// The names are no project's (`api/team/<id>`), and an id can be the same word as a project.
function projectOf(url: string): string | null {
  const m = /^api\/(?!team\/)[^/]+\/([^/?]+)/.exec(url);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

// Sets the mtime in a JSON body, for the retry after a 409 (`onConflict`). The hook can
// also give fields that belong to the same reading (`{ mtime, body }`, the key of the
// text).
function withMtime(opts: FetchOpts | undefined, fresh: unknown): FetchOpts | null {
  const mtime = typeof fresh === 'number' ? fresh : (fresh as Retry | null)?.mtime;
  const extra = typeof fresh === 'object' && fresh ? (fresh as Retry).body : undefined;
  if (typeof mtime !== 'number' || !opts || typeof opts.body !== 'string') return null;
  let body;
  try { body = JSON.parse(opts.body); } catch { return null; }
  // A write without an mtime (a checklist item) gets none from the retry either.
  return { ...opts, body: JSON.stringify({ ...body, ...('mtime' in body && { mtime }), ...extra }) };
}

// Can a retry solve this 409? Read from the answer, never from the message: the file has
// changed since it was read (`diskMtime`), or the card's text has (`markdown-changed`). Any
// other 409, such as a comment that is gone or a column that exists, is not helped by
// sending it again.
async function isStaleRead(res: Response): Promise<boolean> {
  const body = await res.clone().json().catch(() => null);
  return typeof body?.diskMtime === 'number' || body?.code === 'markdown-changed';
}

function mtimeOf(opts: FetchOpts | undefined): number | null {
  if (!opts || typeof opts.body !== 'string') return null;
  try {
    const { mtime } = JSON.parse(opts.body);
    return typeof mtime === 'number' ? mtime : null;
  } catch { return null; }
}

// See the comment on the write pause above. A card write goes to ONE card
// (`api/cards/P/<id>`) and therefore does not match the exception.
const ALWAYS_BORROWS = /^api\/(cards|headers|columns)\/[^/]+$/;
function withOwnMtime(url: string, opts: FetchOpts | undefined, own: OwnMtime | null): FetchOpts | undefined {
  const mtime = mtimeOf(opts);
  if (!own || mtime === null || mtime >= own.to) return opts;
  if (!own.from.has(mtime) && !ALWAYS_BORROWS.test(url)) return opts;
  return withMtime(opts, own.to) || opts;
}

// The chain after a write that was accepted with `sent` and answered `to`. It goes on if
// the write carried the mtime of the previous answer. Otherwise it starts again from that
// reading, or empty when there was none.
function ownAfter(own: OwnMtime | null, sent: number | null, to: number): OwnMtime {
  const from = new Set(own && sent === own.to ? own.from : []);
  if (sent !== null) from.add(sent);
  return { from, to };
}

async function sendWrite(url: string, opts: FetchOpts | undefined, project: string | null, q: WriteQueue | null, borrows = true): Promise<Response> {
  const o = q && q.paused && borrows ? withOwnMtime(url, opts, q.own) : opts;
  let res = await fetch(url, o);
  const start = Date.now();
  let waiting = false;
  try {
    while (res.status === 423 && Date.now() - start < pauseTiming.capMs) {
      const peek = await res.clone().json().catch(() => ({}));
      if (!peek.pause) break;
      if (q) q.paused = true;
      if (!waiting && project) { waiting = true; setWaiting(project, +1); }
      await new Promise(r => setTimeout(r, pauseTiming.pollMs));
      res = await fetch(url, o);
    }
  } finally {
    if (waiting) setWaiting(project!, -1);
  }
  // Must be set HERE, before the queue releases the next write, which starts as soon as
  // this returns and must see the new mtime.
  if (res.ok && q && q.paused) {
    const data = await res.clone().json().catch(() => null);
    if (data && typeof data.mtime === 'number') q.own = ownAfter(q.own, mtimeOf(o), data.mtime);
  }
  return res;
}

// onConflict (optional, only for writes to a project) is called when the write gets a 409.
// The mtime covers the WHOLE file, so a 409 only says that something in it has changed:
// often another card, or a git hook that rewrote PLAN.md. The hook decides whether this
// write is safe to send again, by comparing its own fields with a fresh reading, and
// returns the mtime of that reading. Null means give up: the caller gets the conflict. The
// retry keeps the place in the queue, and there is one per write.
//
// The caller chooses which 409 it retries:
//
// - onConflict: every 409. A write that has been retried does not borrow the mtime of the
//   queue.
// - onPauseConflict: only a 409 in a queue that has been paused. The columns use it:
//   outside a pause the user should see the conflict and decide.
//
// Without a hook every 409 goes to the caller, except for a write without an mtime: it was not
// worked out from any reading. If another program saved the file while the server wrote, nothing
// was saved, and it is sent once more.
type Retry = { mtime: number; body?: Record<string, unknown> };
export type ConflictHook = () => Promise<number | Retry | null> | number | Retry | null;
type ConflictHooks = { onConflict?: ConflictHook; onPauseConflict?: ConflictHook; borrows?: boolean };
async function fetchJson(url: string, opts?: FetchOpts, hooks: ConflictHooks = {}): Promise<any> {
  const method = (opts && opts.method) || 'GET';
  const project = method === 'GET' ? null : projectOf(url);
  let res;
  if (!project) {
    res = await (method === 'GET' ? fetch(url, opts) : sendWrite(url, opts, null, null));
  } else {
    const q: WriteQueue = writeQueues.get(project) || { tail: Promise.resolve(), pending: 0, paused: false, own: null };
    writeQueues.set(project, q);
    q.pending++;
    const mine = q.tail.then(async () => {
      let r = await sendWrite(url, opts, project, q, hooks.borrows);
      const hook = hooks.onConflict ?? (q.paused ? hooks.onPauseConflict : undefined);
      if (r.status === 409 && typeof hook === 'function' && await isStaleRead(r)) {
        let newOpts = null;
        try { newOpts = withMtime(opts, await hook()); } catch { /* the hook found nothing out: give up */ }
        if (newOpts) r = await sendWrite(url, newOpts, project, q, hooks.borrows);
      } else if (r.status === 409 && !hook && mtimeOf(opts) === null && !opts?.signal?.aborted && await isStaleRead(r)) {
        r = await sendWrite(url, opts, project, q, hooks.borrows);
      }
      return r;
    });
    q.tail = mine.catch(() => {});
    try {
      res = await mine;
    } finally {
      q.pending--;
    }
    if (q.pending === 0) writeQueues.delete(project);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = (new Error(serverError(body) || `${res.status} ${res.statusText}`) as Error & { status?: number, body?: any });
    // So that the caller can tell a 409 from other errors.
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return res.json();
}

export function listProjects() {
  return fetchJson(`${BASE}/projects`);
}

export function getBoard(name: string, opts?: { signal?: AbortSignal; cache?: RequestCache }) {
  return fetchJson(`${BASE}/board/${encodeURIComponent(name)}`, opts);
}

// The server decides whether a restart is allowed: only when its code is committed. It
// requires Content-Type: application/json for every POST, because another website cannot
// send that without the browser asking first.
export function restartServer() {
  return fetchJson(`${BASE}/restart`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
}

// With a hook the write never borrows (see the write pause above).
export function saveBoard(name: string, payload: unknown, onConflict?: ConflictHook) {
  return fetchJson(`${BASE}/board/${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }, { onConflict, borrows: !onConflict });
}

// lockId is the panel's own lock on the card. Without it the server stops the panel's own
// save with 423.
function lockHeader(lockId: string | null | undefined): Record<string, string> {
  return lockId ? { 'X-Wahss-Lock-Id': lockId } : {};
}

// force writes past a lock that somebody else holds, like `wahss --force`. The server still
// answers 423 when the holder has refreshed the lock recently, so a session that is alive
// is never overridden.
function forceHeader(force: boolean | undefined): Record<string, string> {
  return force ? { 'X-Wahss-Force': '1' } : {};
}

export function patchCard(project: string, cardId: string, updates: Record<string, unknown>, lockId?: string | null, force?: boolean, onConflict?: ConflictHook) {
  return fetchJson(`${BASE}/cards/${encodeURIComponent(project)}/${encodeURIComponent(cardId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...lockHeader(lockId), ...forceHeader(force) },
    body: JSON.stringify(updates)
  }, { onConflict });
}

export function createCard(project: string, payload: Record<string, unknown>) {
  return fetchJson(`${BASE}/cards/${encodeURIComponent(project)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export function archiveCard(project: string, cardId: string, lockId?: string | null) {
  return fetchJson(`${BASE}/cards/${encodeURIComponent(project)}/${encodeURIComponent(cardId)}/archive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...lockHeader(lockId) },
    body: JSON.stringify({})
  });
}

// Deletes the card from PLAN.md without moving it to the archive. Works for section headings
// too.
export function deleteCard(project: string, cardId: string, lockId?: string | null) {
  return fetchJson(`${BASE}/cards/${encodeURIComponent(project)}/${encodeURIComponent(cardId)}`, {
    method: 'DELETE',
    headers: { ...lockHeader(lockId) }
  });
}

export function createHeader(project: string, payload: Record<string, unknown>) {
  return fetchJson(`${BASE}/headers/${encodeURIComponent(project)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

// `signal` stops a write that waits for a pause: when the dialog is closed, the column must
// not be written afterwards.
type ColumnWriteOptions = { signal?: AbortSignal; onPauseConflict?: ConflictHook };

// { name, before? }, or { columnId } for a built-in column.
export function createColumn(project: string, payload: Record<string, unknown>, { signal, onPauseConflict }: ColumnWriteOptions = {}) {
  return fetchJson(`${BASE}/columns/${encodeURIComponent(project)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal
  }, { onPauseConflict });
}

// The id follows the name: read the new one from `column` in the answer.
export function renameColumn(project: string, columnId: string, payload: Record<string, unknown>, { signal, onPauseConflict }: ColumnWriteOptions = {}) {
  return fetchJson(`${BASE}/columns/${encodeURIComponent(project)}/${encodeURIComponent(columnId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal
  }, { onPauseConflict });
}

// The server answers 409 when the column has cards or text.
export function deleteColumn(project: string, columnId: string, { signal }: ColumnWriteOptions = {}) {
  return fetchJson(`${BASE}/columns/${encodeURIComponent(project)}/${encodeURIComponent(columnId)}`, {
    method: 'DELETE',
    signal
  });
}

// Several operations in one write, all or none. With a hook the write never borrows (see the write
// pause above): the operations were worked out on another board than the one it would then apply to.
export function applyOps(project: string, body: { ops: Record<string, unknown>[]; mtime: number }, { signal, onConflict }: { signal?: AbortSignal; onConflict?: ConflictHook } = {}) {
  return fetchJson(`${BASE}/apply/${encodeURIComponent(project)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  }, { onConflict, borrows: !onConflict });
}

// The people and agents, the same in every project.
// `cards` and `projects` are missing from an older server.
export const getTeam = (): Promise<{ team: (Member & Partial<OpenCards>)[] }> => fetchJson(`${BASE}/team`);
/** `unread`: projects whose cards could not be looked at. `gained`: how many cards already had the id.
    `moved`: the cards that were given to somebody else. */
export type TeamAnswer = { member: Member; team: Member[]; unread?: string[]; gained?: number; moved?: OpenCards };
export function changeTeam(op: TeamOp, signal?: AbortSignal): Promise<TeamAnswer> {
  const who = op.action === 'add' ? '' : `/${encodeURIComponent(op.member.id)}`;
  const body = op.action === 'add' ? { kind: op.kind, name: op.name, ...(op.id && { id: op.id }) } : op.action === 'rename' ? { name: op.name } : op.giveTo ? { giveTo: op.giveTo } : null;
  return fetchJson(`${BASE}/team${who}`, {
    method: { add: 'POST', rename: 'PATCH', delete: 'DELETE' }[op.action],
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    signal
  });
}

export function getArchive(name: string): Promise<string> {
  return fetch(`${BASE}/archive/${encodeURIComponent(name)}`).then(async r => {
    if (!r.ok) throw new Error(serverText(await r.json().catch(() => null), t('error.archiveMissing')));
    return r.text();
  });
}

// `getRepair` is a dry run. `repairIds` writes, and needs the mtime of the dry run, so that
// what is repaired is what the user just saw.
export function getRepair(project: string) {
  return fetchJson(`${BASE}/repair/${encodeURIComponent(project)}`);
}

export function repairIds(project: string, mtime: number, lockId?: string | null) {
  return fetchJson(`${BASE}/repair/${encodeURIComponent(project)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...lockHeader(lockId) },
    body: JSON.stringify({ write: true, mtime })
  });
}
