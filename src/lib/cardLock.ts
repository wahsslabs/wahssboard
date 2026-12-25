// The card's lock as a write sees it: how long it waits for the answer about the lock, and
// what it does when it had to go without. Who releases the lock, and when, is in
// pendingSaves.ts.
//
// The lock is advisory, so without an answer the save must still be sent. An endless wait
// would leave the button at "Saving…", and the board does not poll while something is being
// saved.

import * as pendingSaves from './pendingSaves.ts';

// `waitMs` is how long a write waits for the answer, `abortMs` when the request itself is
// given up. In between a late answer still gives the panel its lock, so no lock is handed
// out without somebody knowing about it.
const timing = { waitMs: 4000, abortMs: 30_000 };
export function __setLockTimingForTest(t: Partial<typeof timing>) { Object.assign(timing, t); }

export type LockAnswer = { lockId: string | null; blocked: boolean; conflict: { locker?: string } | null };

// `answer` is the server's answer, however late. `wait` is the lockId, or null after
// `waitMs`, also when only the body of the answer is missing. Neither promise is rejected:
// without a lock the panel works on.
export function askForLock(ask: { project: string; cardId: string; locker: string; reason: string }): { answer: Promise<LockAnswer>; wait: Promise<string | null> } {
  const none: LockAnswer = { lockId: null, blocked: false, conflict: null };
  const request = async (): Promise<LockAnswer> => {
    const res = await fetch('api/lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...ask, ttlSeconds: 90 }),
      signal: AbortSignal.timeout(timing.abortMs),
    });
    if (res.status === 423) return { ...none, blocked: true, conflict: (await res.json().catch(() => ({}))).conflict || null };
    if (!res.ok) return none;
    return { ...none, lockId: (await res.json())?.lock?.lockId || null };
  };
  const answer = request().catch(() => none);
  const wait = Promise.race([answer.then(s => s.lockId), new Promise<null>(r => { setTimeout(() => r(null), timing.waitMs); })]);
  // A release waits for the answer (pendingSaves.ts), with the same limit: an answer that
  // never comes must not keep a lock that nobody has.
  pendingSaves.lockAsked(wait);
  return { answer, wait };
}

// Runs a write with the card's lock. `lockId` is the lock, or the promise of it. If the
// write went without a lock and was refused (423), the lock may be THIS tab's own: the
// server gave it out, but the answer never arrived. `relock` asks again, the same tab gets
// the same lock, and the write is sent once more. If somebody else has the card there is no
// lock, and the error goes to the caller.
export function writeWithLock<T>(lockId: string | null | Promise<string | null>, relock: (() => Promise<string | null>) | undefined, write: (lockId: string | null) => Promise<T>): Promise<T> {
  const send = (id: string | null) => write(id).catch(async e => {
    if (id || !relock || e?.status !== 423 || e.body?.pause) throw e;
    const fresh = await relock();
    if (!fresh) throw e;
    return write(fresh);
  });
  return lockId !== null && typeof lockId !== 'string' ? lockId.then(send) : send(lockId);
}
