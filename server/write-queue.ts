// The queue of writes while a project is paused for a commit.
//
// A client that cannot wait for the pause sends `X-Wahss-Defer: 1` with
// `POST /api/apply/:project`. index.ts tests the batch and puts it here, and
// executes the entries when the pause is over: one batch per entry, in the order they
// came. This module has the states, the saving, the order, the limits and the log.
// index.ts has the EXECUTION (`execute`) and the answer to the client.
//
// queued → running → written | failed | unknown:
//   - `running` is saved to disk BEFORE the execution. An entry that is `running` when
//     the file is loaded may have been written, so it becomes `unknown` and is never
//     executed again.
//   - NOTHING is executed at start. Pauses are in memory and die with the process,
//     while a commit hook can go on after a restart. An entry that was executed then
//     could be written in the middle of the commit, be rolled back when the hook
//     framework restores the files, and still say `written`. So `queued` becomes
//     `failed` at start.
//   - For the same reason nothing is executed when a pause runs out instead of being
//     released: the commit may still be going on (`failExpired`).
//   - `ok:false` from the batch becomes `failed`: it always comes before the write.
//   - An exception becomes `unknown`: it can come after the write.
//
// A queued entry has no maximum age, since it waits for the commit. Only finished
// entries are removed, by age and then the oldest first.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { writerFromReq } from './card-history.ts';

import type { Op } from './apply.ts';
import { errorBody } from './messages.ts';
import type { Coded } from './messages.ts';

export const QUEUE_STATUSES = Object.freeze(['queued', 'running', 'written', 'failed', 'unknown']);
export const FINAL_STATUSES = Object.freeze(['written', 'failed', 'unknown']);

export const DEFAULT_QUEUE_LIMITS = Object.freeze({
  maxQueuedPerProject: 20,
  retentionMs: 24 * 60 * 60 * 1000,
  maxFinished: 200,
});

/** An entry in the queue, as it is saved in the file. */
export interface QueueEntry {
  id: string;
  project: string;
  client?: string | string[];
  /** X-Wahss-Agent, who signs a comment. */
  agent?: string | string[];
  ops: Op[];
  enqueuedAt: number;
  pauseExpiresAt: number | null;
  status: string;
  finishedAt?: number;
  result?: Record<string, unknown>;
  error?: Coded & { reason?: string; status?: number | null; lock?: unknown; locks?: unknown; forceRefused?: boolean; };
}

// The same writer as in the history. Only the raw header value is saved. Node's type
// allows a list, but `writerFromReq` only reads a string.
export function writerOfClient(client: string | string[] | undefined) {
  return writerFromReq({ headers: client === undefined ? {} : { 'x-wahss-client': client } });
}

// For lists and the log: only the type, id and title. The texts stay in the entry.
function opsSummary(ops: unknown) {
  return (Array.isArray(ops) ? ops : []).map(op => ({
    op: op?.op,
    ...(typeof op?.id === 'string' ? { id: op.id } : {}),
    ...(typeof op?.title === 'string' ? { title: op.title } : {}),
  }));
}

// What an entry looks like in an answer. The raw ops and the client's header value
// never leave the server.
export function publicEntry(e: QueueEntry) {
  return {
    queueId: e.id,
    status: e.status,
    writer: writerOfClient(e.client),
    enqueuedAt: e.enqueuedAt,
    finishedAt: e.finishedAt ?? null,
    ops: opsSummary(e.ops),
    ...(e.result ? e.result : {}),
    ...(e.error ? { error: e.error } : {}),
  };
}

export function createWriteQueue({ statePath, isPaused, execute, now = Date.now, log = () => {}, limits = {} }: { statePath: string; isPaused: (project: string) => boolean; execute: (entry: QueueEntry) => any; now?: () => number; log?: (event: string, fields: Record<string, unknown>) => void; limits?: object; }) {
  const L = { ...DEFAULT_QUEUE_LIMITS, ...limits };
  let entries: QueueEntry[] = [];

  const logEntry = (event: string, e: QueueEntry | null | undefined, extra?: object) => log(event, {
    project: e?.project,
    id: e ? String(e.id).slice(0, 8) : undefined,
    actor: e ? writerOfClient(e.client) : undefined,
    ops: e && Array.isArray(e.ops) ? e.ops.length : undefined,
    ...extra,
  });

  // A temporary file and a rename: a crash in the middle leaves the old file whole.
  // Returns false instead of throwing, since the caller decides what it means.
  function save() {
    try {
      const dir = dirname(statePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const tmp = statePath + '.tmp';
      writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2), 'utf8');
      renameSync(tmp, statePath);
      return true;
    } catch (e) {
      log('not-saved', { error: e.message });
      return false;
    }
  }

  // An entry that is not finished is never removed, however old it is.
  function prune() {
    const limit = now() - L.retentionMs;
    let finished = entries.filter(e => FINAL_STATUSES.includes(e.status));
    const kept = new Set(finished.filter(e => (e.finishedAt ?? 0) > limit));
    finished = finished.filter(e => kept.has(e));
    if (finished.length > L.maxFinished) {
      finished.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      for (const e of finished.slice(0, finished.length - L.maxFinished)) kept.delete(e);
    }
    const before = entries.length;
    entries = entries.filter(e => !FINAL_STATUSES.includes(e.status) || kept.has(e));
    return entries.length !== before;
  }

  // Loads the file at start. Executes nothing, see the top.
  function load() {
    entries = [];
    if (!existsSync(statePath)) return { restored: 0 };
    let data: { entries: any[]; };
    try {
      data = JSON.parse(readFileSync(statePath, 'utf8'));
      if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) throw new Error('the file has no list of entries');
    } catch (e) {
      const corruptPath = `${statePath}.corrupt-${now()}`;
      try { renameSync(statePath, corruptPath); } catch { /* it is already gone */ }
      log('corrupt', { error: e.message, savedAs: corruptPath });
      return { restored: 0, corrupt: true };
    }
    entries = data.entries.filter(e => e && typeof e === 'object' && QUEUE_STATUSES.includes(e.status));
    let failed = 0, unknown = 0;
    const t = now();
    for (const e of entries) {
      if (e.status === 'queued') {
        e.status = 'failed';
        e.finishedAt = t;
        e.error = {
          reason: 'restart',
          error: 'the server restarted while the change was in the queue. It was not saved. Send it again.',
        };
        failed++;
        logEntry('failed', e, { reason: 'restart' });
      } else if (e.status === 'running') {
        e.status = 'unknown';
        e.finishedAt = t;
        e.error = {
          reason: 'restart',
          error: 'the server restarted while the change was being saved. It may have been saved. Check the card before you try again.',
        };
        unknown++;
        logEntry('unknown', e, { reason: 'restart' });
      }
    }
    const pruned = prune();
    if (failed || unknown || pruned) save();
    log('loaded', { entries: entries.length, failed, unknown });
    return { restored: entries.length, failed, unknown };
  }

  const queuedFor = (project: string) => entries.filter(e => e.project === project && e.status === 'queued');

  // Saved BEFORE the answer: an entry that cannot be saved is not queued, and the
  // caller answers 423 as without a queue.
  /** `ops` has passed the test run in index.ts, and so `validateOps`. */
  function enqueue({ project, client, agent, ops, pauseExpiresAt }: { project: string; client?: string | string[]; agent?: string | string[]; ops: Op[]; pauseExpiresAt?: number | null; }): { ok: true; entry: QueueEntry; } | { ok: false; full?: boolean; persistError?: boolean; } {
    if (queuedFor(project).length >= L.maxQueuedPerProject) {
      log('full', { project, queued: L.maxQueuedPerProject });
      return { ok: false, full: true };
    }
    const entry: QueueEntry = {
      id: randomBytes(12).toString('hex'),
      project,
      ...(client === undefined ? {} : { client }),
      ...(agent === undefined ? {} : { agent }),
      ops,
      enqueuedAt: now(),
      pauseExpiresAt: pauseExpiresAt ?? null,
      status: 'queued',
    };
    entries.push(entry);
    if (!save()) {
      entries = entries.filter(e => e !== entry);
      return { ok: false, persistError: true };
    }
    logEntry('queued', entry, { pausedUntil: entry.pauseExpiresAt });
    return { ok: true, entry };
  }

  // Only `ok:true` counts as written.
  function finish(entry: QueueEntry, outcome: any, thrown: any) {
    entry.finishedAt = now();
    const waitedS = Math.round((entry.finishedAt - entry.enqueuedAt) / 1000);
    if (thrown) {
      entry.status = 'unknown';
      entry.error = {
        reason: 'exception',
        error: `something went wrong while the change was being saved. It may have been saved. Check the card before you try again (${thrown.message})`,
      };
      logEntry('unknown', entry, { waitedS, error: thrown.message });
    } else if (outcome && outcome.ok === true) {
      entry.status = 'written';
      entry.result = {
        results: outcome.results ?? [],
        archived: outcome.archived ?? [],
        ...(outcome.notices && outcome.notices.length ? { notices: outcome.notices } : {}),
        ...(outcome.newStat ? { mtime: outcome.newStat.mtimeMs } : {}),
      };
      logEntry('written', entry, { waitedS });
    } else {
      entry.status = 'failed';
      entry.error = {
        status: outcome?.status ?? null,
        ...errorBody({ ...outcome, error: outcome?.error ?? 'unknown error' }),
        ...(outcome?.lock ? { lock: outcome.lock } : {}),
        ...(outcome?.locks ? { locks: outcome.locks } : {}),
        ...(outcome?.forceRefused ? { forceRefused: true } : {}),
      };
      logEntry('failed', entry, { waitedS, status: entry.error.status });
    }
  }

  // Executes the queue of the project, in order, as long as it is not paused. Returns
  // true when nothing is queued any more, false when a new pause or a failed save left
  // entries behind. index.ts lets no other write through until this is true, so that a
  // newer change is never written before an older one.
  function drain(project: string) {
    let changed = false;
    for (;;) {
      // Ask about the pause BEFORE looking for an entry: the question can discover a pause
      // that ran out, and `failExpired` has then changed the queued entries.
      const paused = isPaused(project);
      const entry = entries.find(e => e.project === project && e.status === 'queued');
      if (!entry) break;
      if (paused) return false;
      entry.status = 'running';
      if (!save()) {
        // Without `running` on disk, a crash during the execution could give a second one
        // after the restart. So it is not executed.
        entry.status = 'queued';
        logEntry('not-saved', entry, { step: 'running' });
        return false;
      }
      let outcome, thrown = null;
      try { outcome = execute(entry); } catch (e) { thrown = e; }
      finish(entry, outcome, thrown);
      changed = true;
      save();
    }
    if (changed && prune()) save();
    return true;
  }

  // The pause ran out instead of being released, so the queued entries are never
  // executed. A later `resume` does not bring them back.
  function failExpired(project: string) {
    const t = now();
    let count = 0;
    for (const e of entries) {
      if (e.project !== project || e.status !== 'queued') continue;
      e.status = 'failed';
      e.finishedAt = t;
      e.error = {
        reason: 'pause-expired',
        error: 'the pause ran out before the commit was done. The change was not saved. Send it again.',
      };
      count++;
      logEntry('failed', e, { reason: 'pause-expired', waitedS: Math.round((t - e.enqueuedAt) / 1000) });
    }
    if (count) save();
    return count;
  }

  // Runs at intervals: executes what is left after a release that no write followed.
  function tick() {
    const projects = new Set(entries.filter(e => e.status === 'queued').map(e => e.project));
    for (const p of projects) drain(p);
    if (prune()) save();
  }

  // Reading does not change the file: an entry that is too old is left out here and
  // removed by the next tick.
  const visible = (project: string) => {
    const limit = now() - L.retentionMs;
    return entries.filter(e => e.project === project
      && (!FINAL_STATUSES.includes(e.status) || (e.finishedAt ?? 0) > limit));
  };

  function list(project: string) {
    return visible(project).map(publicEntry);
  }

  // What the clients read: how many are queued, and the entries that failed or have an
  // unknown outcome.
  function summary(project: string) {
    const mine = visible(project);
    return {
      queued: mine.filter(e => e.status === 'queued').length,
      failed: mine.filter(e => e.status === 'failed' || e.status === 'unknown').map(publicEntry),
    };
  }

  return { load, enqueue, drain, failExpired, tick, list, summary };
}
