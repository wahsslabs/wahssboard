// Locks on single cards. The board locks a card while it is open, and the CLI with
// `wahss begin`. Another client's write to THAT card gets 423, other cards are not
// affected.
//
// A lock runs out by itself, so a crashed client blocks nobody for long. The locks
// are only in memory: a restart releases them all, which is intended.

import { writerFromReq } from './card-history.ts';
import { message } from './messages.ts';
import type { Message } from './messages.ts';

export interface Lock {
  lockId: string;
  project: string;
  cardId: string;
  locker: string;
  reason: string;
  acquiredAt: number;
  lastRefreshAt: number;
  expiresAt: number;
  pendingWriter?: { by: string; reason: string; at: number; };
}
const locks: Map<string, Lock> = new Map(); // key: `${project}:${cardId}`

let counter = 0;
function generateLockId() {
  counter += 1;
  return `lock_${counter}_${Date.now().toString(36)}`;
}

const DEFAULT_TTL_SECONDS = 30;
const CLEANUP_INTERVAL_MS = 10_000;

// ── Active holder: --force must not override a living session ──
//
// `--force` is for an ABANDONED lock (a crashed `wahss begin`). It must never write
// over a card that somebody is editing on the board. How long ago the lock was
// refreshed tells the two apart: the board refreshes its lock all the time the card
// is open, `wahss begin` never does. An abandoned lock with a long `--ttl` can
// therefore be overridden after the window, long before it runs out.
//
// THE WINDOW MUST BE AT LEAST THE TTL OF THE BOARD'S LOCK. If it is shorter there is
// a gap where the lock is alive but looks abandoned, and a short network problem is
// enough for --force to write over an open card.
export const PANEL_LOCK_TTL_SECONDS = 90;
// For tests, which cannot wait for a lock to grow old. It only changes the window,
// and the server warns about it at start, so that it is never on unnoticed.
const WINDOW_OVERRIDE = Number(process.env.WAHSS_LOCK_ACTIVE_WINDOW_MS);
export const ACTIVE_REFRESH_WINDOW_MS = Number.isFinite(WINDOW_OVERRIDE) && WINDOW_OVERRIDE > 0
  ? WINDOW_OVERRIDE
  : PANEL_LOCK_TTL_SECONDS * 1000;
// Warn when the variable EXISTS, not when the value differs: an invalid value ("60s")
// falls back to the default, and somebody who tried to change it must be told.
export const ACTIVE_WINDOW_IS_OVERRIDDEN = process.env.WAHSS_LOCK_ACTIVE_WINDOW_MS !== undefined;

// A lock without `lastRefreshAt` counts as NOT active on purpose: otherwise nothing
// could release a lock that we know nothing about.
export function isActivelyRefreshed(lock: Lock | null | undefined, now = Date.now()) {
  if (!lock || typeof lock.lastRefreshAt !== 'number') return false;
  return now - lock.lastRefreshAt < ACTIVE_REFRESH_WINDOW_MS;
}

// The advice must point at the RIGHT holder: `ui-<id>` is the board, `cli-auto` the
// server's own lock during one request (withAutoLock), `cli@<pid>` is `wahss begin`.
export function forceRefusedMessage(locker: unknown): Message {
  const name = String(locker || '');
  if (name.startsWith('ui-')) {
    return message('lock-held-by-panel');
  }
  // This lock has no `begin`, so the advice to run `wahss end` would be wrong. It
  // counts as active since acquireLock always sets lastRefreshAt, so a write at the
  // same time can end up here. It goes away by itself in seconds.
  if (name === 'cli-auto') {
    return message('lock-held-by-write');
  }
  return message('lock-held', { holder: name || 'another client' });
}

// The reason the board gives for its lock. `wahss show` and every conflict print it,
// so it is replaced by a text here. `Panel öppen` is from a tab with an older bundle.
const BOARD_REASONS = ['panel', 'Panel öppen'];
const reasonText = (reason: string | undefined) => (BOARD_REASONS.includes(reason ?? '') ? 'open on the board' : reason || '');

function keyFor(project: string, cardId: string) {
  return `${project}:${cardId}`;
}

// Fails when ANOTHER locker has the card. The same locker gets a new TTL.
export function acquireLock({ project, cardId, locker, reason, ttlSeconds }: { project: string; cardId: string; locker?: string; reason?: string; ttlSeconds?: unknown; }): { ok: true; lock: Lock; } | { ok: false; conflict: Lock; } {
  const key = keyFor(project, cardId);
  const now = Date.now();
  const existing = locks.get(key);
  if (existing && existing.expiresAt > now && existing.locker !== locker) {
    return { ok: false, conflict: { ...existing } };
  }
  const ttl = (typeof ttlSeconds === 'number' && ttlSeconds > 0)
    ? ttlSeconds
    : DEFAULT_TTL_SECONDS;
  // A refresh keeps the lockId, so that the CLI does not have to change it.
  const lockId = (existing && existing.locker === locker)
    ? existing.lockId
    : generateLockId();
  const lock: Lock = {
    lockId,
    project,
    cardId,
    locker: locker || 'anonymous',
    reason: reasonText(reason),
    acquiredAt: existing && existing.locker === locker ? existing.acquiredAt : now,
    // Set also when the same locker locks again: the board does that after a 404, and the
    // living session would otherwise look abandoned to --force.
    lastRefreshAt: now,
    expiresAt: now + ttl * 1000,
  };
  locks.set(key, lock);
  return { ok: true, lock };
}

// Notes on the lock that somebody else was refused (423), so that the open card can
// show that another client wants to write. The lock itself does not change.
//
// `by` is DERIVED from the request, not passed in. withAutoLock only gets here in a
// race that no test can trigger, so a wrong value from that caller would go unnoticed.
export function notePendingWriter({ project, cardId, req, reason }: { project: string; cardId: string; req: import('./card-history.ts').ReqLike; reason?: string; }) {
  const key = keyFor(project, cardId);
  const existing = locks.get(key);
  if (!existing || existing.expiresAt <= Date.now()) return false;
  existing.pendingWriter = { by: writerFromReq(req), reason: reason || '', at: Date.now() };
  return true;
}

// Only the lockId releases a lock. One that does not exist counts as released.
export function releaseLock({ lockId }: { lockId: unknown; }) {
  for (const [key, val] of locks.entries()) {
    if (val.lockId === lockId) {
      locks.delete(key);
      return { ok: true, released: true, project: val.project, cardId: val.cardId };
    }
  }
  return { ok: true, released: false };
}

// Gives a lock a new TTL and keeps its lockId. A lock that has run out is gone, and
// the caller must take a new one.
export function refreshLock({ lockId, ttlSeconds }: { lockId: unknown; ttlSeconds?: unknown; }): { ok: true; lock: Lock; } | { ok: false; reason: string; } {
  const now = Date.now();
  for (const [key, val] of locks.entries()) {
    if (val.lockId !== lockId) continue;
    if (val.expiresAt <= now) {
      locks.delete(key);
      return { ok: false, reason: 'no-such-lock' };
    }
    const ttl = (typeof ttlSeconds === 'number' && ttlSeconds > 0)
      ? ttlSeconds
      : DEFAULT_TTL_SECONDS;
    val.expiresAt = now + ttl * 1000;
    // What --force reads. Without it an open card would look abandoned although its lock
    // is refreshed.
    val.lastRefreshAt = now;
    return { ok: true, lock: { ...val } };
  }
  return { ok: false, reason: 'no-such-lock' };
}

// Moves locks to the new ids when `wahss repair` changes the ids of cards (`mapping`:
// oldId to newId). Otherwise the lock stays on an id that no card has, and the
// repaired card is unprotected in the middle of its owner's begin/end. Only the
// owner's own locks and abandoned ones get here: another active lock has given 423.
export function moveLocks({ project, mapping }: { project: string; mapping: Map<string, string>; }) {
  let moved = 0;
  for (const [oldId, newId] of mapping) {
    const existing = locks.get(keyFor(project, oldId));
    if (!existing) continue;
    locks.delete(keyFor(project, oldId));
    locks.set(keyFor(project, newId), { ...existing, cardId: newId });
    moved++;
  }
  return moved;
}

// The active lock on a card, or null. `exemptLockId` lets the owner's own writes
// through (the CLI sends X-Wahss-Lock-Id).
export function getLock({ project, cardId, exemptLockId }: { project: string; cardId: string; exemptLockId?: string | string[] | null; }) {
  const key = keyFor(project, cardId);
  const existing = locks.get(key);
  if (!existing) return null;
  if (existing.expiresAt <= Date.now()) {
    locks.delete(key);
    return null;
  }
  if (exemptLockId && existing.lockId === exemptLockId) return null;
  return existing;
}

export function listLocksForProject(project: string) {
  const now = Date.now();
  const out = [];
  for (const val of locks.values()) {
    if (val.project !== project) continue;
    if (val.expiresAt <= now) continue;
    out.push({
      lockId: val.lockId,
      cardId: val.cardId,
      locker: val.locker,
      reason: val.reason,
      acquiredAt: val.acquiredAt,
      expiresAt: val.expiresAt,
      pendingWriter: val.pendingWriter || null,
    });
  }
  return out;
}

// So that the Map does not grow forever.
function sweepExpired() {
  const now = Date.now();
  for (const [key, val] of locks.entries()) {
    if (val.expiresAt <= now) locks.delete(key);
  }
}

let sweepHandle: ReturnType<typeof setInterval> | null = null;
export function startSweeper() {
  if (sweepHandle) return;
  sweepHandle = setInterval(sweepExpired, CLEANUP_INTERVAL_MS);
  if (typeof sweepHandle.unref === 'function') sweepHandle.unref();
}
export function stopSweeper() {
  if (sweepHandle) {
    clearInterval(sweepHandle);
    sweepHandle = null;
  }
}

// Only for tests.
export function _resetForTests() {
  locks.clear();
  counter = 0;
}
