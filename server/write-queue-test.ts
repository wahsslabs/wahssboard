// Unit tests of the write queue (server/write-queue.ts): the states, what is saved, the order
// and the limits. `isPaused`, `execute` and the clock belong to the test, and the state file
// is in a temporary folder. No HTTP and no PLAN.md; server/write-queue-e2e-test.ts tests the
// whole chain to disk. Plain node, run by `npm test` (test:fast).

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createWriteQueue, publicEntry, DEFAULT_QUEUE_LIMITS, QUEUE_STATUSES } from './write-queue.ts';

let failed = 0;
let passed = 0;
function eq(got, expected, label) {
  if (JSON.stringify(got) === JSON.stringify(expected)) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}
function truthy(v, label) {
  if (v) { passed++; } else { failed++; console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`); }
}

const root = mkdtempSync(resolve(tmpdir(), 'wahss-queue-unit-'));
let n = 0;
// A folder per case, so that no assertion depends on the order. `r.paused` controls isPaused,
// `r.ran` holds what was executed, `r.t.now` is the clock. Every `mk()` is a new instance on
// the same state file, a restart.
const OK = () => ({ ok: true, results: [], archived: [] });
function rig({ execute = OK, limits }: { execute?: any; limits?: any; } = {}) {
  const dir = resolve(root, `fall-${++n}`);
  mkdirSync(dir);
  const statePath = resolve(dir, 'write-queue-5004.json');
  const r: any = { dir, statePath, logs: [], t: { now: 1_700_000_000_000 }, paused: true, ran: 0 };
  r.mk = () => createWriteQueue({
    statePath,
    isPaused: () => r.paused,
    execute: (e) => { r.ran++; return execute(e, r); },
    now: () => r.t.now,
    log: (event, field) => r.logs.push({ event, ...field }),
    limits,
  });
  // Without a file the answer is an empty queue, so that an assertion fails instead of a
  // throw.
  r.disk = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { entries: [] });
  return r;
}
const add = (title) => [{ op: 'add', title }];

try {
  eq(QUEUE_STATUSES, ['queued', 'running', 'written', 'failed', 'unknown'], 'the set of statuses');

  // ── enqueue saves before it answers ──
  {
    const r = rig();
    const q = r.mk();
    q.load();
    const res = q.enqueue({ project: 'P', client: 'chat', ops: add('A'), pauseExpiresAt: 123 });
    truthy(res.ok && /^[0-9a-f]{24}$/.test(res.entry?.id), 'enqueue: ok, with an id of 24 hex digits');
    const d = r.disk();
    eq(d.entries.map(e => [e.id, e.status, e.client, e.project]), [[res.entry?.id, 'queued', 'chat', 'P']],
      'enqueue: the entry is on disk as queued when enqueue returns');
    eq(q.summary('P'), { queued: 1, failed: [] }, 'summary: one queued, none failed');
    eq(q.list('P').map(e => [e.status, e.writer, e.ops]), [['queued', 'chat', [{ op: 'add', title: 'A' }]]],
      'list: the public form, with the writer from the client and a summary of the operations');
    eq(q.list('Other'), [], 'list: the queue is per project');
  }

  // ── drain respects isPaused ──
  {
    const r = rig();
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', client: 'chat', ops: add('A') });
    eq(q.drain('P'), false, 'drain during a pause: answers that the queue is not empty');
    q.tick();
    eq(r.ran, 0, 'drain/tick during a pause: nothing is executed');
    eq(r.disk().entries[0]?.status, 'queued', 'drain during a pause: the entry stays queued');
    r.paused = false;
    eq(q.drain('P'), true, 'drain after the pause: the queue is empty');
    eq(r.ran, 1, 'drain after the pause: the entry is executed once');
    eq(q.drain('P'), true, 'drain again: nothing left');
    eq(r.ran, 1, 'drain again: nothing is executed twice');
  }

  // ── A new pause between two entries: the rest wait ──
  {
    const order = [];
    const r = rig({ execute: (e, rr) => { order.push(e.ops[0].title); rr.paused = true; return OK(); } });
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', ops: add('A') });
    q.enqueue({ project: 'P', ops: add('B') });
    r.paused = false;
    eq(q.drain('P'), false, 'a new pause after the first entry: drain answers false');
    eq(order, ['A'], 'a new pause after the first entry: the second waits for the next commit');
    eq(q.summary('P').queued, 1, 'a new pause: one entry left in the queue');
  }

  // ── First in, first out ──
  {
    const order = [];
    const r = rig({ execute: (e) => { order.push(e.ops[0].title); return OK(); } });
    const q = r.mk();
    q.load();
    for (const t of ['A', 'B', 'C']) { q.enqueue({ project: 'P', ops: add(t) }); r.t.now += 1000; }
    q.enqueue({ project: 'Q', ops: add('Q1') });
    r.paused = false;
    q.drain('P');
    eq(order, ['A', 'B', 'C'], 'order: the entries are executed in the order they came');
    eq(q.summary('Q').queued, 1, 'order: draining is per project, the other project\'s entry is not touched');
  }

  // ── running is saved before the entry is executed, and a new instance never runs it again
  // ──
  {
    let snapshot = null;
    const r = rig({ execute: (e, rr) => { snapshot = readFileSync(rr.statePath, 'utf8'); return OK(); } });
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', ops: add('A') });
    r.paused = false;
    q.drain('P');
    eq(r.ran, 1, 'running: CONTROL the entry was executed');
    eq(JSON.parse(snapshot).entries.map(e => e.status), ['running'],
      'running: the state file says running while execute runs');
    // A crash in the middle: the file looks like this snapshot.
    writeFileSync(r.statePath, snapshot, 'utf8');
    const after = r.mk();
    after.load();
    after.drain('P');
    after.tick();
    eq(r.ran, 1, 'running: a new instance never executes the entry again');
    eq(after.list('P').map(e => e.status), ['unknown'], 'running: the entry becomes unknown after a restart');
  }

  // ── Nothing is executed at the start ──
  {
    const r = rig();
    writeFileSync(r.statePath, JSON.stringify({
      version: 1,
      entries: [
        { id: 'a'.repeat(24), project: 'P', client: 'chat', ops: add('queued'), enqueuedAt: r.t.now - 5000, status: 'queued' },
        { id: 'b'.repeat(24), project: 'P', client: 'chat', ops: add('halfway'), enqueuedAt: r.t.now - 5000, status: 'running' },
        { id: 'c'.repeat(24), project: 'P', client: 'chat', ops: add('finished'), enqueuedAt: r.t.now - 5000, finishedAt: r.t.now - 1000, status: 'written', result: { results: [] } },
      ],
    }), 'utf8');
    r.paused = false;
    const q = r.mk();
    const res = q.load();
    eq(r.ran, 0, 'start: load executes nothing');
    const byId = Object.fromEntries(q.list('P').map(e => [e.queueId[0], e]));
    eq([byId.a?.status, byId.a?.error?.reason], ['failed', 'restart'], 'start: queued becomes failed with the reason restart');
    eq([byId.b?.status, byId.b?.error?.reason], ['unknown', 'restart'], 'start: running becomes unknown');
    eq(byId.c?.status, 'written', 'start: a finished entry stays');
    eq([res.failed, res.unknown], [1, 1], 'start: load reports the counts');
    eq(r.disk().entries.map(e => e.status), ['failed', 'unknown', 'written'], 'start: the new states are saved');
    q.tick();
    q.drain('P');
    eq(r.ran, 0, 'start: a tick after load does not execute them either');
    truthy(r.logs.some(l => l.event === 'loaded'), 'start: [queue] loaded is logged');
    eq(q.summary('P').failed.map(e => e.status), ['failed', 'unknown'], 'summary: failed and unknown are listed');
  }

  // ── An exception: unknown, never failed ──
  {
    const r = rig({ execute: () => { throw new Error('bom'); } });
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', ops: add('A') });
    r.paused = false;
    eq(q.drain('P'), true, 'exception: drain goes on and answers true');
    const e = q.list('P')[0] || {};
    eq(e.status, 'unknown', 'exception: the outcome is unknown, since the entry may have written');
    truthy(/check the card/i.test(e.error?.error) && /bom/.test(e.error?.error), 'exception: the error says to check the card, and has the reason');
    eq(r.disk().entries[0]?.status, 'unknown', 'exception: the final state is saved');
  }

  // ── ok:false carries the server's error word for word ──
  {
    const lock = { lockId: 'L1', locker: 'ui-x' };
    const r = rig({ execute: () => ({ ok: false, status: 423, error: 'locked cards (nothing was written): X (op 0)', lock: lock, locks: [lock] }) });
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', ops: [{ op: 'edit', id: 'X', title: 'Y' }] });
    r.paused = false;
    q.drain('P');
    const e = q.list('P')[0] || {};
    eq([e.status, e.error], ['failed', { status: 423, error: 'locked cards (nothing was written): X (op 0)', lock: lock, locks: [lock] }],
      'ok:false: failed with status, error and locks word for word');
    eq(e.ops, [{ op: 'edit', id: 'X', title: 'Y' }], 'ok:false: the summary of the operations has id and title');
  }

  // ── written carries the result ──
  {
    const r = rig({ execute: () => ({ ok: true, results: [{ index: 0, op: 'add', id: 'new-id' }], archived: [], newStat: { mtimeMs: 42 } }) });
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', client: 'cli', ops: add('A') });
    r.t.now += 7000;
    r.paused = false;
    q.drain('P');
    const e = q.list('P')[0] || {};
    eq([e.status, e.writer, e.results, e.mtime, e.finishedAt], ['written', 'code', [{ index: 0, op: 'add', id: 'new-id' }], 42, r.t.now],
      'written: result, writer, mtime and end time');
    const line = r.logs.find(l => l.event === 'written');
    eq([line?.project, line?.id?.length, line?.actor, line?.ops, line?.waitedS], ['P', 8, 'code', 1, 7], '[queue] written: project, start of the id, writer, number of operations, seconds waited');
  }

  // ── The limit of the queue, per project ──
  {
    const r = rig();
    const q = r.mk();
    q.load();
    const max = DEFAULT_QUEUE_LIMITS.maxQueuedPerProject;
    let ok = 0;
    for (let i = 0; i < max; i++) if (q.enqueue({ project: 'P', ops: add(`k${i}`) }).ok) ok++;
    eq(ok, max, `limit: ${max} entries are accepted`);
    const full = q.enqueue({ project: 'P', ops: add('too many') });
    eq([full.ok, full.full], [false, true], 'limit: the next entry is rejected as full');
    eq(r.disk().entries.length, max, 'limit: the rejected entry is not saved');
    eq(q.enqueue({ project: 'Other', ops: add('x') }).ok, true, 'limit: it applies per project');
  }

  // ── Cleaning up only removes finished entries ──
  {
    const day = DEFAULT_QUEUE_LIMITS.retentionMs;
    const r = rig();
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', ops: add('old queued') });
    q.enqueue({ project: 'Q', ops: add('is-written') });
    r.paused = false;
    q.drain('Q');
    r.paused = true;
    r.t.now += day + 1000;
    eq(q.list('Q'), [], 'cleaning up: a finished entry older than 24 h is not shown');
    q.tick();
    eq(r.disk().entries.map(e => [e.project, e.status]), [['P', 'queued']],
      'cleaning up: the tick removes the finished entry but never a queued one, however old');
    eq(q.summary('P').queued, 1, 'cleaning up: the queued entry stays');
  }
  {
    const r = rig({ limits: { maxFinished: 3 } });
    const q = r.mk();
    q.load();
    for (const t of ['A', 'B', 'C', 'D', 'E']) {
      q.enqueue({ project: 'P', ops: add(t) });
      r.paused = false; q.drain('P'); r.paused = true;
      r.t.now += 1000;
    }
    eq(q.list('P').map(e => e.ops[0].title), ['C', 'D', 'E'], 'cleaning up: at most maxFinished finished entries, the oldest are removed');
  }

  // ── The limit only counts queued entries ──
  {
    const r = rig();
    const q = r.mk();
    q.load();
    const max = DEFAULT_QUEUE_LIMITS.maxQueuedPerProject;
    for (let i = 0; i < max; i++) q.enqueue({ project: 'P', ops: add(`s${i}`) });
    r.paused = false;
    q.drain('P');
    r.paused = true;
    eq(q.list('P').filter(e => e.status === 'written').length, max, `limit: CONTROL ${max} finished entries within 24 h`);
    eq(q.enqueue({ project: 'P', ops: add('after the last cards') }).ok, true,
      'limit: finished entries do not count, a new one is queued although 20 finished ones exist');
  }

  // ── An expired pause: queued entries are never executed ──
  {
    const r = rig();
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', client: 'chat', ops: add('A') });
    q.enqueue({ project: 'P', ops: add('B') });
    q.enqueue({ project: 'Q', ops: add('other project') });
    r.t.now += 5000;
    eq(q.failExpired('P'), 2, 'expired pause: failExpired marks the project\'s queued entries');
    r.paused = false;
    eq(q.drain('P'), true, 'expired pause: the queue is empty afterwards');
    q.tick();
    eq(r.ran, 1, 'expired pause: none of the project\'s entries is executed, only the other project\'s');
    const p = q.list('P');
    eq(p.map(e => [e.status, e.error?.reason]), [['failed', 'pause-expired'], ['failed', 'pause-expired']],
      'expired pause: the entries get failed with the reason pause-expired');
    truthy(/ran out/.test(p[0]?.error?.error) && /Send it again/.test(p[0]?.error?.error), 'expired pause: the error says that the pause ran out and that the write must be sent again');
    eq(r.disk().entries.filter(e => e.project === 'P').map(e => e.status), ['failed', 'failed'], 'expired pause: the final state is saved');
    eq(q.list('Q').map(e => e.status), ['written'], 'expired pause: another project\'s entry is not affected');
    eq(q.failExpired('P'), 0, 'expired pause: a new expiry touches no finished entries');
    truthy(r.logs.some(l => l.event === 'failed' && l.reason === 'pause-expired'), 'expired pause: [queue] failed with pause-expired is logged');
  }

  // ── A corrupt file ──
  {
    const r = rig();
    writeFileSync(r.statePath, '{not json', 'utf8');
    const q = r.mk();
    const res = q.load();
    eq(res.corrupt, true, 'corrupt: load reports it');
    eq(q.list('P'), [], 'corrupt: the queue starts empty');
    truthy(readdirSync(r.dir).some(f => f.startsWith('write-queue-5004.json.corrupt-')), 'corrupt: the file is renamed to .corrupt-<ts>');
    truthy(r.logs.some(l => l.event === 'corrupt'), 'corrupt: [queue] corrupt is logged');
  }

  // Asking whether the pause is on may itself find that it has run out, which calls
  // failExpired. So drain must look for its entry AFTER asking, or it executes one that just
  // became failed.
  {
    const r = rig();
    let q = null;
    let discovered = false;
    q = createWriteQueue({
      statePath: r.statePath, now: () => r.t.now, log: () => {},
      isPaused: () => { if (!discovered) { discovered = true; q.failExpired('P'); } return false; },
      execute: () => { r.ran++; return OK(); },
    });
    q.load();
    q.enqueue({ project: 'P', ops: add('A') });
    q.tick();
    eq([r.ran, q.list('P').map(e => [e.status, e.error?.reason])], [0, [['failed', 'pause-expired']]],
      'expired pause: an expiry found while asking about the pause marks the entry before drain takes it');
  }

  // ── A state file of the wrong shape: corrupt, never a crash ──
  for (const content of ['{"version":1}', '{"entries":"x"}', 'null', '[]']) {
    const r = rig();
    writeFileSync(r.statePath, content, 'utf8');
    const q = r.mk();
    let res, thrown = null;
    try { res = q.load(); } catch (e) { thrown = e; }
    eq([thrown ? thrown.message : null, res?.corrupt], [null, true], `wrong shape ${content}: load does not throw, the file counts as corrupt`);
    eq(q.list('P'), [], `wrong shape ${content}: the queue starts empty`);
  }

  // ── A failed save ──
  if (process.getuid && process.getuid() !== 0) {
    const r = rig();
    const q = r.mk();
    q.load();
    q.enqueue({ project: 'P', ops: add('A') });
    chmodSync(r.dir, 0o500);
    try {
      const res = q.enqueue({ project: 'P', ops: add('B') });
      eq([res.ok, res.persistError], [false, true], 'failed save: an entry that cannot be saved is not queued');
      eq(q.summary('P').queued, 1, 'failed save: the unsaved entry is not in memory either');
      r.paused = false;
      eq(q.drain('P'), false, 'failed save: running cannot be saved, drain answers false');
      eq(r.ran, 0, 'failed save: the entry is not executed without running on disk');
      eq(q.list('P').map(e => e.status), ['queued'], 'failed save: the entry stays queued');
      truthy(r.logs.some(l => l.event === 'not-saved'), 'failed save: it is logged under [queue]');
    } finally {
      chmodSync(r.dir, 0o700);
    }
    eq(q.drain('P'), true, 'failed save: when the file can be saved again the queue is emptied');
    eq(r.ran, 1, 'failed save: ...and the entry is executed once');
  }

  // ── publicEntry: raw operations and the client's header value never leave the server ──
  {
    const pub = publicEntry({ id: 'x'.repeat(24), project: 'P', client: 'cowork', ops: [{ op: 'add', title: 'T', body: 'secret body' }], enqueuedAt: 1, status: 'queued' } as any);
    eq(pub, { queueId: 'x'.repeat(24), status: 'queued', writer: 'cowork', enqueuedAt: 1, finishedAt: null, ops: [{ op: 'add', title: 'T' }] },
      'publicEntry: only id, status, writer, times and the summary of the operations');
    eq(publicEntry({ id: 'y', ops: [], status: 'queued', enqueuedAt: 1 } as any).writer, 'me', 'publicEntry: without a client the writer is me');
  }

  truthy(!existsSync(resolve(root, 'write-queue.json')), 'CONTROL no file without a port was created');
} catch (e) {
  failed++;
  console.log(`FAIL  write-queue-test threw: ${e.stack || e}`);
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { }
}

console.log(`\nwrite-queue-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
