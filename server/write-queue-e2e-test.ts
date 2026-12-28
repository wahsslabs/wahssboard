// The write queue during a pause, on a real server with a real PLAN.md and raw HTTP.
// write-queue-test.ts tests the states with everything around them faked; this file tests the
// whole chain from the check to the disk, and what only shows between processes: a restart
// (SIGKILL and a new server) and two instances on one WAHSS_STATE_DIR.
//
// The servers use a temporary config and state and a port that the system picks. Every PID is
// killed in `finally`.
//
// The main instance has a tick of 600,000 ms. No tick can empty the queue during the test, so
// when a queued entry lands after `resume`, it is the check before the next write that emptied
// it. The case where a pause runs out uses a second instance with a short tick.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(__dirname, 'index.ts');

let failed = 0, passed = 0;
function eq(got, expected, label) {
  if (JSON.stringify(got) === JSON.stringify(expected)) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}
function truthy(v, label) {
  if (v) { passed++; } else { failed++; console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`); }
}

// Wait against a time limit, never for a number of rounds: a loaded computer is slow.
async function waitFor(condition, limitMs = 120_000) {
  const end = Date.now() + limitMs;
  for (;;) {
    let value = null;
    try { value = await condition(); } catch { /* not up yet */ }
    if (value || Date.now() >= end) return value;
    await new Promise<void>(r => setTimeout(r, 100));
  }
}
function freePort() {
  return new Promise<any>(r => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = (probe.address() as AddressInfo);
      probe.close(() => r(port));
    });
  });
}

const dir = mkdtempSync(resolve(tmpdir(), 'wahss-queue-e2e-'));
const stateDir = resolve(dir, 'logs');
const configPath = resolve(dir, 'config.json');
const project = {};
for (const name of ['Café', 'Other', 'Full', 'Archive', 'Control']) {
  mkdirSync(resolve(dir, name), { recursive: true });
  project[name] = resolve(dir, name, 'PLAN.md');
}
const missingPath = resolve(dir, 'Missing', 'PLAN.md'); // the folder is never created

const card = (title, id) => ['### ' + title, '- **Added:** 2026-08-01', `- **Id:** ${id}`, ''];
const JUST_CREATED = card('Justnow created', '2026-08-01:justnow-created').join('\n') + '\n';
const LOCKED_ID = '2026-08-01:lockable-card';
const VANISHING_ID = card('Vanishes', '2026-08-01:vanishes').join('\n') + '\n';
const PLAN = [
  '# Café – Plan', '', '---', '',
  '## Backlog', '',
  ...card('Free card', '2026-08-01:free-card'),
  ...card('Lockable card', LOCKED_ID),
  ...card('Vanishes', '2026-08-01:vanishes'),
  ...card('Justnow created', '2026-08-01:justnow-created'),
  '## Doing', '', '## Review', '', '## Waiting', '', '## Done', '',
].join('\n') + '\n';
// Archive: one card to archive and a Done with one card too many, so that the automatic
// archiving writes PLAN-ARCHIVE.md in the same batch.
const ARCHIVE_ID = '2026-08-01:archived';
const ARCHIVE_PLAN = [
  '# Archive – Plan', '', '---', '', '## Backlog', '',
  ...card('Archived', ARCHIVE_ID),
  '## Doing', '', '## Review', '', '## Done', '',
  ...Array.from({ length: 11 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return ['### Finished ' + n, '- **Added:** 2026-08-01', `- **Completed:** 2026-08-${n}`, `- **Id:** 2026-08-01:finished-${n}`, ''];
  }).flat(),
].join('\n') + '\n';
const ARCHIVE_ARCHIVE = '# Archive – Archive\n\nOlder Done cards from `PLAN.md`. Newest first.\n\n---\n\n';
const EMPTY = ['# Plan', '', '---', '', '## Backlog', '', '## Doing', '', '## Review', '', '## Done', ''].join('\n') + '\n';
// Control: the dry run (`check: true`). Done has one card too many, so EVERY batch on the
// project archives something; a dry run that leaked into the writing would touch PLAN-ARCHIVE.md
// too.
const K_ID = '2026-08-01:control-card';
const K_PLAN = [
  '# Control – Plan', '', '---', '', '## Backlog', '',
  ...card('Control card', K_ID),
  '## Doing', '', '## Review', '', '## Done', '',
  ...Array.from({ length: 11 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return ['### K-finished ' + n, '- **Added:** 2026-08-01', `- **Completed:** 2026-08-${n}`, `- **Id:** 2026-08-01:k-finished-${n}`, ''];
  }).flat(),
].join('\n') + '\n';
const K_ARCHIVE = '# Control – Archive\n\nOlder Done cards from `PLAN.md`. Newest first.\n\n---\n\n';

const servers = [];
function startServer(port, extraEnv = {}) {
  const proc = spawn('node', [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      WAHSS_CONFIG: configPath,
      WAHSS_STATE_DIR: stateDir,
      XPC_SERVICE_NAME: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(proc);
  const s = { proc, url: `http://127.0.0.1:${port}`, log: '' };
  proc.stdout.on('data', d => { s.log += d; });
  proc.stderr.on('data', d => { s.log += d; });
  return s;
}
async function up(s) {
  const ok = await waitFor(async () => (await fetch(`${s.url}/api/projects`)).ok);
  if (!ok) { console.log(s.log); throw new Error('the server did not start'); }
  return ok;
}
function killed(s, signal = 'SIGTERM') {
  return new Promise<void>(r => {
    if (s.proc.exitCode !== null || s.proc.signalCode !== null) return r();
    s.proc.once('exit', () => r());
    s.proc.kill(signal);
  });
}

const enc = encodeURIComponent;
async function api(base, method, path, { body, headers = {} }: { body?: any; headers?: Record<string, string>; } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, body: json };
}
const DEFER = { 'X-Wahss-Defer': '1', 'X-Wahss-Client': 'chat' };
const CLI = { 'X-Wahss-Client': 'cli' };
const HOLDER = 'queue-test-holder-1';
const pause = (base, name, ttlSeconds = 600, holder = HOLDER) =>
  api(base, 'POST', `/api/pause/${enc(name)}`, { body: { ttlSeconds, holder } });
const release = (base, name, holder = HOLDER) => api(base, 'DELETE', `/api/pause/${enc(name)}/${holder}`);
const enqueue = (base, name, ops, headers: Record<string, string> = DEFER) => api(base, 'POST', `/api/apply/${enc(name)}`, { body: { ops }, headers });
const queue = async (base, name) => (await api(base, 'GET', `/api/queue/${enc(name)}`)).body;
const read = (name) => readFileSync(project[name], 'utf8');
const mtime = (name) => statSync(project[name]).mtimeMs;
const count = (text, s) => text.split(s).length - 1;
const history = () => {
  const p = resolve(stateDir, 'card-history.jsonl');
  return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
};
// The same format as the server: HH:MM in local time.
const clockTime = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

try {
  writeFileSync(project['Café'], PLAN, 'utf8');
  writeFileSync(project['Other'], EMPTY, 'utf8');
  writeFileSync(project['Full'], EMPTY, 'utf8');
  writeFileSync(project['Archive'], ARCHIVE_PLAN, 'utf8');
  writeFileSync(resolve(dir, 'Archive', 'PLAN-ARCHIVE.md'), ARCHIVE_ARCHIVE, 'utf8');
  writeFileSync(project['Control'], K_PLAN, 'utf8');
  writeFileSync(resolve(dir, 'Control', 'PLAN-ARCHIVE.md'), K_ARCHIVE, 'utf8');
  writeFileSync(configPath, JSON.stringify({ projects: [
    { name: 'Café', path: project['Café'] },
    { name: 'Other', path: project['Other'] },
    { name: 'Full', path: project['Full'] },
    { name: 'Archive', path: project['Archive'] },
    { name: 'Control', path: project['Control'] },
    { name: 'Missing', path: missingPath },
  ] }), 'utf8');

  const portA = await freePort();
  let A = startServer(portA, { WAHSS_QUEUE_TICK_MS: '600000' });
  truthy(await up(A), 'queue-e2e: the server started');
  truthy(/WARNING: WAHSS_QUEUE_TICK_MS/.test(A.log), 'queue-e2e: the start log warns about the tick setting');

  // ── What a client gets during a pause ──
  const p1 = await pause(A.url, 'Café');
  eq(p1.status, 200, 'queue-e2e: CONTROL Café is paused');
  const expiresAt = p1.body.expiresAt;
  const before = read('Café');
  const mtimeBefore = mtime('Café');

  const r1 = await enqueue(A.url, 'Café', [{ op: 'add', title: 'Queued first' }]);
  eq(r1.status, 202, 'queue-e2e: a deferred apply during a pause gives 202');
  truthy(r1.body?.queued === true && /^[0-9a-f]{24}$/.test(r1.body?.queueId || ''), 'queue-e2e: the response has queued and a queueId');
  eq(r1.body?.pause, { project: 'Café', expiresAt }, 'queue-e2e: the response has the time when the pause runs out');
  eq([read('Café') === before, mtime('Café')], [true, mtimeBefore], 'queue-e2e: the file is byte-identical with the same mtime after a 202');
  {
    const q = await queue(A.url, 'Café');
    eq([q.paused, q.queue.queued, q.entries.map(e => [e.queueId, e.status, e.writer])],
      [true, 1, [[r1.body?.queueId, 'queued', 'chat']]], 'queue-e2e: GET /api/queue shows the entry as queued with the writer chat');
    const b = (await api(A.url, 'GET', `/api/board/${enc('Café')}`)).body;
    eq(b.queue, { queued: 1, failed: [] }, 'queue-e2e: the board response has the queue\'s summary');
  }

  // Without the header, or with another value: 423.
  {
    const r = await enqueue(A.url, 'Café', [{ op: 'add', title: 'Without header' }], { 'X-Wahss-Client': 'chat' });
    eq([r.status, Boolean(r.body?.pause), 'queueFull' in (r.body || {})], [423, true, false], 'queue-e2e: without X-Wahss-Defer apply gives 423 with pause');
    const r0 = await enqueue(A.url, 'Café', [{ op: 'add', title: 'Wrong value' }], { 'X-Wahss-Defer': 'true' });
    eq(r0.status, 423, 'queue-e2e: X-Wahss-Defer with another value than 1 gives 423');
  }
  // The header on another route queues nothing.
  {
    const r = await api(A.url, 'POST', `/api/cards/${enc('Café')}`, { body: { title: 'Via cards' }, headers: DEFER });
    eq(r.status, 423, 'queue-e2e: X-Wahss-Defer on POST /api/cards gives 423');
    const rp = await api(A.url, 'PATCH', `/api/cards/${enc('Café')}/${enc('2026-08-01:free-card')}`, { body: { title: 'Via patch' }, headers: DEFER });
    eq(rp.status, 423, 'queue-e2e: X-Wahss-Defer on PATCH /api/cards gives 423');
  }
  // What only holds right now cannot be queued.
  {
    const ops = [{ op: 'add', title: 'Moment' }];
    const rm = await api(A.url, 'POST', `/api/apply/${enc('Café')}`, { body: { ops, mtime: mtimeBefore }, headers: DEFER });
    truthy(rm.status === 400 && /mtime/.test(rm.body?.error), 'queue-e2e: X-Wahss-Defer with mtime gives 400');
    const rl = await enqueue(A.url, 'Café', ops, { ...DEFER, 'X-Wahss-Lock-Id': 'lock-xyz' });
    truthy(rl.status === 400 && /Lock-Id/.test(rl.body?.error), 'queue-e2e: X-Wahss-Defer with X-Wahss-Lock-Id gives 400');
    const rf = await enqueue(A.url, 'Café', ops, { ...DEFER, 'X-Wahss-Force': '1' });
    truthy(rf.status === 400 && /Force/.test(rf.body?.error), 'queue-e2e: X-Wahss-Defer with X-Wahss-Force gives 400');
  }
  // The dry run rejects at once. "The file may be an older version" is only added to an error
  // that depends on the file's content (an unknown card, a missing column or section), never
  // to one about the call's own content, which waiting does not cure.
  {
    const addition = (r) => /is committing/.test(r.body?.error) && /do not create the card again/.test(r.body?.error);
    const rt = await enqueue(A.url, 'Café', [{ op: 'add', title: 'Table', body: '<table><tr><td>x</td></tr></table>' }]);
    truthy(rt.status === 400 && /table/.test(rt.body?.error), 'queue-e2e: an error in the content (<table>) gives 400 when it is queued, not 202');
    eq(addition(rt), false, 'queue-e2e: ...without the words about an older file, since waiting does not cure it');
    const ru = await enqueue(A.url, 'Café', [{ op: 'edit', id: 'no-such-alls', title: 'x' }]);
    truthy(ru.status === 400 && ru.body?.code === 'cards-unknown' && addition(ru)
      && ru.body?.error.includes(`after ${clockTime(expiresAt)}`),
    'queue-e2e: an unknown id gives 400 with those words, the end of the pause (HH:MM) and "do not create the card again"');
    const rs = await enqueue(A.url, 'Café', [{ op: 'add', title: 'Sectionless', section: 'No such heading' }]);
    truthy(rs.status === 400 && /no section heading/.test(rs.body?.error) && addition(rs), 'queue-e2e: an unknown section in add gives 400 with those words');
    const rk = await enqueue(A.url, 'Café', [{ op: 'move', id: '2026-08-01:free-card', column: 'later' }]);
    truthy(rk.status === 400 && /^column-unknown/.test(rk.body?.code) && addition(rk), 'queue-e2e: a column that is missing in the file gives 400 with those words');
  }
  // A missing file gives 404 through the queue too.
  {
    eq((await pause(A.url, 'Missing')).status, 200, 'queue-e2e: CONTROL Missing is paused');
    const r = await enqueue(A.url, 'Missing', [{ op: 'add', title: 'No file' }]);
    truthy(r.status === 404 && r.body?.code === 'plan-missing', 'queue-e2e: a missing PLAN.md gives the usual 404 through the queue');
    eq((await queue(A.url, 'Missing')).entries, [], 'queue-e2e: ...and nothing is queued');
    await release(A.url, 'Missing');
  }
  // A locked card: 423 with the route's own error body (locks and lock), nothing queued.
  {
    const lock = await api(A.url, 'POST', '/api/lock', { body: { project: 'Café', cardId: LOCKED_ID, locker: 'ui-queue-test', ttlSeconds: 60 } });
    eq(lock.status, 200, 'queue-e2e: CONTROL the card is locked');
    const r = await enqueue(A.url, 'Café', [{ op: 'edit', id: LOCKED_ID, title: 'Locked now' }]);
    eq([r.status, r.body?.locks?.length, r.body?.lock?.lockId], [423, 1, lock.body.lock.lockId],
      'queue-e2e: a locked card gives 423 with locks and lock through the queue');
    eq((await queue(A.url, 'Café')).entries.length, 1, 'queue-e2e: ...and nothing is queued');
    await api(A.url, 'DELETE', `/api/lock/${lock.body.lock.lockId}`);
  }
  // /API in capitals: the check covers any case.
  {
    const r = await api(A.url, 'POST', `/API/cards/${enc('Café')}`, { body: { title: 'Uppercase past' } });
    eq(r.status, 423, 'queue-e2e: POST /API/cards during a pause gives 423');
    const rp = await api(A.url, 'PATCH', `/API/cards/${enc('Café')}/${enc('2026-08-01:free-card')}`, { body: { title: 'Uppercase past' } });
    eq(rp.status, 423, 'queue-e2e: PATCH /API/cards during a pause gives 423');
    const rv = await api(A.url, 'POST', `/Api/apply/${enc('Café')}`, { body: { ops: [{ op: 'add', title: 'Uppercase path' }] }, headers: DEFER });
    eq(rv.status, 202, 'queue-e2e: /Api/apply with X-Wahss-Defer is queued like /api/apply');
    const rpaus = await api(A.url, 'POST', `/api/PAUSE/${enc('Café')}`, { body: { ttlSeconds: 600, holder: HOLDER } });
    eq(rpaus.status, 200, 'queue-e2e: /api/PAUSE is exempt from the check like /api/pause');
  }
  eq(read('Café'), before, 'queue-e2e: nothing above touched PLAN.md during the pause');

  // Another project writes freely during the pause.
  {
    const r = await enqueue(A.url, 'Other', [{ op: 'add', title: 'Other during the pause' }], CLI);
    eq(r.status, 200, 'queue-e2e: another project writes freely while Café is paused');
  }

  // ── A file set aside during the pause ──
  // A pre-commit framework may have set PLAN.md aside: the file is then an older version where
  // a card just created is missing. The dry run says so clearly, and a queued add lands in the
  // restored file.
  const current = read('Café');
  writeFileSync(project['Café'], current.replace(JUST_CREATED, ''), 'utf8');
  truthy(!read('Café').includes('Justnow created'), 'queue-e2e: CONTROL the older file lacks the card');
  {
    const r = await enqueue(A.url, 'Café', [{ op: 'edit', id: '2026-08-01:justnow-created', title: 'Changed during the stash' }]);
    truthy(r.status === 400 && /do not create the card again/.test(r.body?.error),
      'queue-e2e: a card missing in the older file gives 400 with "do not create the card again"');
    const ra = await enqueue(A.url, 'Café', [{ op: 'add', title: 'Under stash' }]);
    eq(ra.status, 202, 'queue-e2e: an add is queued while the file is set aside');
  }
  writeFileSync(project['Café'], current, 'utf8'); // the framework puts it back

  // A card that is locked when the entry is executed, and one that is gone: both fail visibly.
  const rLocked = await enqueue(A.url, 'Café', [{ op: 'edit', id: LOCKED_ID, title: 'Locked when it ran' }]);
  eq(rLocked.status, 202, 'queue-e2e: CONTROL an edit of the unlocked card is queued');
  const lock2 = await api(A.url, 'POST', '/api/lock', { body: { project: 'Café', cardId: LOCKED_ID, locker: 'ui-queue-test', ttlSeconds: 60 } });
  eq(lock2.status, 200, 'queue-e2e: CONTROL the card is locked after that');
  const rGone = await enqueue(A.url, 'Café', [{ op: 'edit', id: '2026-08-01:vanishes', title: 'Gone' }]);
  eq(rGone.status, 202, 'queue-e2e: CONTROL an edit of the card that will disappear is queued');
  writeFileSync(project['Café'], read('Café').replace(VANISHING_ID, ''), 'utf8');
  const lockedBlock = card('Lockable card', LOCKED_ID).join('\n');
  truthy(read('Café').includes(lockedBlock), 'queue-e2e: CONTROL the locked card is in the file before the release');

  // ── The queue is emptied before the next write ──
  {
    const s = await release(A.url, 'Café');
    eq(s.body?.paused, false, 'queue-e2e: CONTROL the pause is released');
    await new Promise<void>(r => setTimeout(r, 300));
    eq((await queue(A.url, 'Café')).queue.queued, 5,
      'queue-e2e: CONTROL no tick emptied the queue, so below it is the check before a write that does');
    const direct = await enqueue(A.url, 'Café', [{ op: 'add', title: 'Directly after' }], CLI);
    eq(direct.status, 200, 'queue-e2e: a direct write after the release goes through');
    const q = await queue(A.url, 'Café');
    eq(q.entries.map(e => [e.ops[0].id ?? e.ops[0].title, e.status]), [
      ['Queued first', 'written'], ['Uppercase path', 'written'], ['Under stash', 'written'],
      [LOCKED_ID, 'failed'], ['2026-08-01:vanishes', 'failed'],
    ], 'queue-e2e: the queue was emptied in order before the direct write was let through');
    const plan = read('Café');
    eq(['Queued first', 'Uppercase path', 'Under stash', 'Directly after', 'Justnow created'].map(t => count(plan, `### ${t}\n`)), [1, 1, 1, 1, 1],
      'queue-e2e: every queued add is there exactly once, and the card missing in the older file is still there');
    const first = q.entries[0];
    truthy(first.results?.[0]?.id && plan.includes(`- **Id:** ${first.results[0].id}`), 'queue-e2e: the result of the written entry has the card\'s id');
    const h = history().filter(r => r.action === 'create');
    const iQueued = h.findIndex(r => r.title === 'Queued first');
    const iDirect = h.findIndex(r => r.title === 'Directly after');
    truthy(iQueued !== -1 && iDirect !== -1 && iQueued < iDirect, 'queue-e2e: the history has the queued card before the direct one');
    eq([h[iQueued]?.writer, h[iDirect]?.writer], ['chat', 'code'], 'queue-e2e: the queued write has the client\'s writer (chat)');
    const locked = q.entries[3];
    eq([locked.error?.status, locked.error?.lock?.lockId], [423, lock2.body.lock.lockId], 'queue-e2e: a card locked when it is executed → failed 423 with the lock');
    truthy(plan.includes(lockedBlock) && !plan.includes('Locked when it ran'), 'queue-e2e: ...and the locked card is byte for byte unchanged');
    truthy(q.entries[4].error?.status === 400 && q.entries[4].error?.code === 'cards-unknown', 'queue-e2e: a removed card → failed 400 with the server\'s error');
    const b = (await api(A.url, 'GET', `/api/board/${enc('Café')}`)).body;
    eq([b.queue.queued, b.queue.failed.map(e => e.status)], [0, ['failed', 'failed']], 'queue-e2e: the board response lists the failed queued writes');
    truthy(A.log.includes('[queue] ') && A.log.includes('"event":"written"') && A.log.includes('"event":"failed"'),
      'queue-e2e: [queue] lines for written and failed in the log');
    await api(A.url, 'DELETE', `/api/lock/${lock2.body.lock.lockId}`);
  }

  // ── The same before other writes than apply ──
  // A save that the web client held back (PATCH /api/cards) or a drag (PUT /api/board) may
  // come before the tick when the pause is released. If it landed first, the queued entry
  // would overwrite a newer change and still be `written`. So the queue is emptied before
  // EVERY write to the project.
  const FREE_ID = '2026-08-01:free-card';
  {
    eq((await pause(A.url, 'Café')).status, 200, 'queue-e2e: CONTROL Café is paused before the PATCH case');
    const rq = await enqueue(A.url, 'Café', [{ op: 'edit', id: FREE_ID, body: 'Queued body before patch' }]);
    eq(rq.status, 202, 'queue-e2e: CONTROL an edit is queued before the PATCH case');
    await release(A.url, 'Café');
    const from = history().length;
    const rp = await api(A.url, 'PATCH', `/api/cards/${enc('Café')}/${enc(LOCKED_ID)}`, { body: { title: 'Lockable card, direct patch' } });
    eq(rp.status, 200, 'queue-e2e: CONTROL a direct PATCH after the release goes through');
    eq((await queue(A.url, 'Café')).entries.find(e => e.queueId === rq.body?.queueId)?.status, 'written',
      'queue-e2e: a direct PATCH /api/cards empties the queue first, the queued entry is written');
    const h = history().slice(from);
    const iQueued = h.findIndex(x => x.action === 'edit' && x.cardId === FREE_ID && x.writer === 'chat');
    const iDirect = h.findIndex(x => x.action === 'edit' && x.cardId === LOCKED_ID);
    truthy(iQueued !== -1 && iDirect !== -1 && iQueued < iDirect, 'queue-e2e: ...and the history has the queued change before the PATCH');
  }
  {
    eq((await pause(A.url, 'Café')).status, 200, 'queue-e2e: CONTROL Café is paused before the drag case');
    const rq = await enqueue(A.url, 'Café', [{ op: 'edit', id: LOCKED_ID, body: 'Queued body before drag' }]);
    eq(rq.status, 202, 'queue-e2e: CONTROL an edit is queued before the drag case');
    const b = (await api(A.url, 'GET', `/api/board/${enc('Café')}`)).body;
    const columns = b.columns.map(c => ({ id: c.id, cards: c.cards.filter(x => x.id !== FREE_ID).map(x => ({ id: x.id })) }));
    columns.find(c => c.id === 'doing').cards.push({ id: FREE_ID });
    await release(A.url, 'Café');
    const from = history().length;
    const rd = await api(A.url, 'PUT', `/api/board/${enc('Café')}`, { body: { columns: columns } });
    eq(rd.status, 200, 'queue-e2e: CONTROL a drag (PUT /api/board) after the release goes through');
    eq((await queue(A.url, 'Café')).entries.find(e => e.queueId === rq.body?.queueId)?.status, 'written',
      'queue-e2e: a drag (PUT /api/board) empties the queue first, the queued entry is written');
    const h = history().slice(from);
    const iQueued = h.findIndex(x => x.action === 'edit' && x.cardId === LOCKED_ID && x.writer === 'chat');
    const iDrag = h.findIndex(x => x.action === 'move' && x.cardId === FREE_ID);
    truthy(iQueued !== -1 && iDrag !== -1 && iQueued < iDrag, 'queue-e2e: ...and the history has the queued change before the drag');
    truthy(read('Café').includes('Queued body before drag'), 'queue-e2e: ...and the queued body is in the file after the drag');

    // The route checks the layout before it writes: a drag whose layout lacks a card would
    // otherwise remove it from the file with a 200. This only shows that the ROUTE asks; the
    // cases of the rule are in unit-test.ts (checkBoardLayout).
    const fileBefore = read('Café');
    const withoutTheCard = columns.map(c => ({ id: c.id, cards: c.cards.filter(x => x.id !== FREE_ID) }));
    const rt = await api(A.url, 'PUT', `/api/board/${enc('Café')}`, { body: { columns: withoutTheCard } });
    eq([rt.status, read('Café') === fileBefore, String(rt.body?.error).includes(FREE_ID)], [400, true, true],
      `queue-e2e: a drag whose layout lacks a card is rejected, the file is untouched and the error names the card (${rt.body?.error})`);

    // The same incomplete layout with an OLD mtime: 409, not 400. The client reads the board
    // again at 409, so the order of the two checks decides what somebody gets who dragged
    // while another created a card.
    const rg = await api(A.url, 'PUT', `/api/board/${enc('Café')}`, { body: { columns: withoutTheCard, mtime: mtime('Café') - 5000 } });
    eq([rg.status, read('Café') === fileBefore], [409, true], 'queue-e2e: an old picture of the board gives 409 also when it lacks a card');

    // The old column id: the route must write the NORMALISED layout. With the raw one
    // serializePlan skips `pausat`, and the card is gone.
    const toPausat = columns.map(c => (c.id === 'waiting'
      ? { id: 'pausat', cards: [...c.cards, { id: FREE_ID }] }
      : { id: c.id, cards: c.cards.filter(x => x.id !== FREE_ID) }));
    truthy(toPausat.some(c => c.id === 'pausat'), 'queue-e2e: CONTROL the file has a Waiting column to address by the old id');
    const rn = await api(A.url, 'PUT', `/api/board/${enc('Café')}`, { body: { columns: toPausat } });
    const afterNorm = (await api(A.url, 'GET', `/api/board/${enc('Café')}`)).body;
    eq([rn.status, afterNorm.columns.find(c => c.cards.some(x => x.id === FREE_ID))?.id], [200, 'waiting'],
      'queue-e2e: a card dragged to the old column id pausat is in waiting afterwards');
  }

  // ── The dry run does not touch PLAN-ARCHIVE.md ──
  // A queued archive operation and a Done with too many cards both write PLAN-ARCHIVE.md in the
  // writing step. The dry run must return BEFORE it, or the archive is written once when
  // queued and again when executed.
  {
    const archivePath = resolve(dir, 'Archive', 'PLAN-ARCHIVE.md');
    const archive = () => readFileSync(archivePath, 'utf8');
    eq((await pause(A.url, 'Archive')).status, 200, 'queue-e2e: CONTROL Archive is paused');
    const planBefore = read('Archive');
    const r = await enqueue(A.url, 'Archive', [{ op: 'archive', id: ARCHIVE_ID }]);
    eq(r.status, 202, 'queue-e2e: CONTROL an archive operation is queued');
    eq([archive(), read('Archive') === planBefore], [ARCHIVE_ARCHIVE, true], 'queue-e2e: PLAN-ARCHIVE.md and PLAN.md are untouched after a 202');
    await release(A.url, 'Archive');
    eq((await enqueue(A.url, 'Archive', [{ op: 'add', title: 'Archive directly' }], CLI)).status, 200, 'queue-e2e: CONTROL a direct write after the release');
    eq((await queue(A.url, 'Archive')).entries.find(e => e.queueId === r.body?.queueId)?.status, 'written', 'queue-e2e: CONTROL the queued archiving is written');
    const a = archive();
    eq([count(a, '### Archived'), count(a, '### Finished ')], [1, 1],
      'queue-e2e: PLAN-ARCHIVE.md has the archived card and the surplus from Done exactly once each');
    eq(count(read('Archive'), '### Archived\n'), 0, 'queue-e2e: ...and the card has left PLAN.md');
  }

  // ── The dry run: `check: true` ──
  // A request with `check: true` never writes its batch, is never queued and never signals in
  // the panel. This tests the first two on a real server: the disk, the history, the server's
  // record of its own writes and the queue. The signal in the panel and the cases with locks
  // are in e2e-write-test.ts.
  {
    const kPath = project['Control'];
    const kArchive = resolve(dir, 'Control', 'PLAN-ARCHIVE.md');
    const readK = () => readFileSync(kPath, 'utf8');
    const readKArchive = () => readFileSync(kArchive, 'utf8');
    const check = (body, headers = CLI) => api(A.url, 'POST', `/api/apply/${enc('Control')}`, { body, headers });
    const serverMtime = async () => (await api(A.url, 'GET', '/api/projects')).body.projects.find(p => p.name === 'Control').serverMtime;
    // Everywhere a write would leave a trace: the files byte for byte, the mtime of PLAN.md,
    // the card history and the server's record of its own write (serverMtime).
    const traces = async () => [readK(), readKArchive(), statSync(kPath).mtimeMs, history().length, await serverMtime()];
    const EDIT = [{ op: 'edit', id: K_ID, size: 'S' }];

    // A valid file.
    {
      const before = await traces();
      const r = await check({ ops: EDIT, check: true });
      eq([r.status, r.body?.check, r.body?.results?.map(x => [x.op, x.id])], [200, true, [['edit', K_ID]]],
        'check: a valid batch gives 200 with check: true and the result per operation');
      eq(await traces(), before, 'check: PLAN.md and PLAN-ARCHIVE.md byte-identical, mtime untouched, no history line, the server\'s record untouched');
      // Done has one card too many: a real run would have archived it.
      eq(r.body?.wouldArchive, [{ id: '2026-08-01:k-finished-11', title: 'K-finished 11' }],
        'check: a batch that would archive has wouldArchive with the card');
      eq('archived' in (r.body || {}), false, 'check: ...and no archived field that a client could read as done');
      eq(readKArchive(), K_ARCHIVE, 'check: PLAN-ARCHIVE.md untouched although a real run would have archived');
    }
    // add + edit $x: the made-up id of the dry run never leaves the server.
    {
      const r = await check({ ops: [{ op: 'add', ref: 'x', title: 'New in the check' }, { op: 'edit', id: '$x', size: 'M' }], check: true });
      eq(r.status, 200, 'check: CONTROL add + edit $x gives 200');
      eq(r.body?.results?.map(x => [x.op, x.id, x.ref]), [['add', null, 'x'], ['edit', '$x', undefined]],
        'check: add gets the id null and its ref, edit $x reports $x');
      eq(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(JSON.stringify(r.body)), false,
        'check: no line in the response has a UUID');
    }
    // The same status and error text as a real apply, and neither of them writes.
    for (const [name, ops] of [
      ['an unknown id', [{ op: 'edit', id: '2026-08-01:no-such', size: 'S' }]],
      ['disallowed HTML', [{ op: 'edit', id: K_ID, body: 'before <table><tr><td>x</td></tr></table> after' }]],
      ['an unknown column', [{ op: 'move', id: K_ID, column: 'later' }]],
    ]) {
      const before = await traces();
      const dry = await check({ ops, check: true });
      const real = await check({ ops });
      truthy(dry.status >= 400, `check: CONTROL ${name} is rejected`);
      eq([dry.status, dry.body?.error], [real.status, real.body?.error], `check: ${name} gives the same status and error text as a real apply`);
      eq(await traces(), before, `check: ...and ${name} leaves no traces`);
    }
    // mtime is checked as usual, and a matching one still writes nothing.
    {
      const before = await traces();
      const rWrong = await check({ ops: EDIT, check: true, mtime: before[2] - 5000 }, { 'X-Wahss-Client': 'chat' });
      eq(rWrong.status, 409, 'check + mtime: another mtime gives 409 as usual');
      const rRight = await check({ ops: EDIT, check: true, mtime: before[2] }, { 'X-Wahss-Client': 'chat' });
      eq([rRight.status, rRight.body?.check], [200, true], 'check + mtime: a matching mtime gives the dry run\'s 200');
      eq(await traces(), before, 'check + mtime: ...and no write');
    }
    // The type: only a boolean or null. A truthy value is never interpreted.
    for (const error of ['true', 1, 'false', 0, {}]) {
      const before = await traces();
      const r = await check({ ops: EDIT, check: error });
      truthy(r.status === 400 && /check must be/.test(r.body?.error || ''), `check: ${JSON.stringify(error)} gives 400 (taken neither as a dry run nor as a real one)`);
      eq(await traces(), before, `check: ...and ${JSON.stringify(error)} writes nothing`);
    }
    // false and null are a real run.
    for (const [value, title] of [[false, 'Real false'], [null, 'Real null']]) {
      const r = await check({ ops: [{ op: 'add', title: title }], check: value });
      eq([r.status, 'check' in (r.body || {}), Array.isArray(r.body?.archived)], [200, false, true], `check: ${value} is a real run (the response has archived, not check)`);
      eq(count(readK(), `### ${title}\n`), 1, `check: ...and the card was written (${value})`);
    }

    // During a pause.
    eq((await pause(A.url, 'Control')).status, 200, 'check: CONTROL Control is paused');
    const queued = async () => (await queue(A.url, 'Control')).entries.length;
    {
      const before = await traces();
      const without = await check({ ops: EDIT, check: true });
      eq([without.status, Boolean(without.body?.pause)], [423, true], 'check during a pause without defer: 423 with pause, like a real write');
      const checked = await check({ ops: EDIT, check: true }, DEFER);
      truthy(checked.status === 400 && /check cannot be queued/.test(checked.body?.error || ''),
        'check during a pause with defer: 400, a dry run is never queued');
      eq(await queued(), 0, 'check during a pause with defer: ...and the queue is empty');
      // The worst case: a truthy value with defer during a pause could be taken for a real run
      // and queued.
      for (const error of ['true', 1]) {
        const r = await check({ ops: EDIT, check: error }, DEFER);
        truthy(r.status === 400 && /check must be/.test(r.body?.error || ''), `check ${JSON.stringify(error)} with defer during a pause: 400`);
      }
      eq(await queued(), 0, 'check "true"/1 with defer during a pause: ...the queue is empty');
      eq(await traces(), before, 'check during a pause: nothing above left a trace');
      // false and null with defer during a pause are queued as usual.
      const rf = await check({ ops: [{ op: 'add', title: 'Queued false' }], check: false }, DEFER);
      const rn = await check({ ops: [{ op: 'add', title: 'Queued null' }], check: null }, DEFER);
      eq([rf.status, rn.status, await queued()], [202, 202, 2], 'check false/null with defer during a pause: queued as usual (202)');
    }
    await release(A.url, 'Control');
    eq((await check({ ops: [{ op: 'add', title: 'Control directly' }] })).status, 200, 'check: CONTROL a direct write after the release empties the queue');
    eq(['Queued false', 'Queued null'].map(t => count(readK(), `### ${t}\n`)), [1, 1], 'check: CONTROL the queued real entries were written');
    // Defer without a pause: the header has no effect, the dry run answers at once.
    {
      const before = await traces();
      const r = await check({ ops: EDIT, check: true }, DEFER);
      eq([r.status, r.body?.check], [200, true], 'check + defer, no pause: 200, a dry run');
      eq(await traces(), before, 'check + defer, no pause: ...nothing written');
    }
  }

  // ── A full queue ──
  {
    eq((await pause(A.url, 'Full')).status, 200, 'queue-e2e: CONTROL Full is paused');
    const fullBefore = read('Full');
    const titles = Array.from({ length: 20 }, (_, i) => `F${String(i + 1).padStart(2, '0')}`);
    const st = [];
    for (const t of titles) st.push((await enqueue(A.url, 'Full', [{ op: 'add', title: t }])).status);
    eq(st.every(s => s === 202), true, 'queue-e2e: 20 entries are queued');
    const r = await enqueue(A.url, 'Full', [{ op: 'add', title: 'F21' }]);
    eq([r.status, r.body?.queueFull, Boolean(r.body?.pause)], [423, true, true], 'queue-e2e: the 21st gives 423 with queueFull and pause');
    eq(read('Full'), fullBefore, 'queue-e2e: ...and the file is untouched');
    await release(A.url, 'Full');
    eq((await enqueue(A.url, 'Full', [{ op: 'add', title: 'Full directly' }], CLI)).status, 200, 'queue-e2e: CONTROL a direct write after the release');
    const plan = read('Full');
    eq(titles.map(t => count(plan, `### ${t}\n`)), titles.map(() => 1), 'queue-e2e: all 20 queued cards were written exactly once');
    eq(count(plan, '### F21\n'), 0, 'queue-e2e: the rejected card was never written');
    const order = history().filter(h => h.action === 'create' && /^F\d\d$/.test(h.title)).map(h => h.title);
    eq(order, titles, 'queue-e2e: the entries were written in the order they came');
  }

  // ── A restart during a pause: nothing is executed at the start ──
  {
    eq((await pause(A.url, 'Café')).status, 200, 'queue-e2e: CONTROL Café is paused again');
    const r = await enqueue(A.url, 'Café', [{ op: 'add', title: 'Before restart' }]);
    eq(r.status, 202, 'queue-e2e: CONTROL the entry is queued before the restart');
    const planBefore = read('Café');
    await killed(A, 'SIGKILL');
    A = startServer(portA, { WAHSS_QUEUE_TICK_MS: '600000' });
    truthy(await up(A), 'queue-e2e: a new server on the same port');
    eq((await api(A.url, 'GET', `/api/pause/${enc('Café')}`)).body?.paused, false, 'queue-e2e: CONTROL the restart released the pause');
    const post = (await queue(A.url, 'Café')).entries.find(e => e.queueId === r.body?.queueId);
    eq([post?.status, post?.error?.reason], ['failed', 'restart'], 'queue-e2e: the queued entry ends as failed/restart after SIGKILL and a new server');
    eq(read('Café'), planBefore, 'queue-e2e: nothing from the queue was executed at the start');
    eq((await enqueue(A.url, 'Café', [{ op: 'add', title: 'After restart' }], CLI)).status, 200, 'queue-e2e: CONTROL a direct write after the restart');
    eq(count(read('Café'), '### Before restart\n'), 0, 'queue-e2e: ...and the first write after the restart does not execute it either');
  }

  // ── The queue cannot be emptied: no write is let past it ──
  // The state file cannot be saved, so the queued entry cannot be marked `running` and is not
  // executed. Then no later write may land before it: 503, and the file is untouched.
  if (process.getuid && process.getuid() !== 0) {
    eq((await pause(A.url, 'Other', 600, 'queue-test-holder-2')).status, 200, 'queue-e2e: CONTROL Other is paused');
    const r = await enqueue(A.url, 'Other', [{ op: 'add', title: 'Persist test' }]);
    eq(r.status, 202, 'queue-e2e: CONTROL the entry is queued');
    await release(A.url, 'Other', 'queue-test-holder-2');
    const otherBefore = read('Other');
    chmodSync(stateDir, 0o500);
    let blocked;
    try {
      blocked = await enqueue(A.url, 'Other', [{ op: 'add', title: 'Past the queue' }], CLI);
    } finally {
      chmodSync(stateDir, 0o700);
    }
    truthy(blocked.status === 503 && blocked.body?.code === 'queue-not-saved',
      'queue-e2e: when the queue cannot be emptied a later write is not let through (503)');
    eq(read('Other'), otherBefore, 'queue-e2e: ...and the file is untouched');
    eq((await enqueue(A.url, 'Other', [{ op: 'add', title: 'Past the queue' }], CLI)).status, 200, 'queue-e2e: CONTROL when the file can be saved again the write goes through');
    const h = history();
    const iQueued = h.findIndex(x => x.title === 'Persist test');
    const iLate = h.findIndex(x => x.title === 'Past the queue');
    truthy(count(read('Other'), '### Persist test\n') === 1 && iQueued !== -1 && iQueued < iLate,
      'queue-e2e: ...and the queued entry landed first, once');
  }

  // ── Two instances on one state folder ──
  const portB = await freePort();
  let B = null;
  {
    eq((await pause(A.url, 'Other')).status, 200, 'queue-e2e: CONTROL Other is paused in A');
    const ra = await enqueue(A.url, 'Other', [{ op: 'add', title: 'A-post' }]);
    eq(ra.status, 202, 'queue-e2e: CONTROL A queues an entry');
    const aFile = resolve(stateDir, `write-queue-${portA}.json`);
    truthy(existsSync(aFile), 'queue-e2e: the state file has the port in its name');
    const aBefore = readFileSync(aFile, 'utf8');
    B = startServer(portB, { WAHSS_QUEUE_TICK_MS: '100' });
    truthy(await up(B), 'queue-e2e: a second instance starts on the same STATE_DIR');
    eq(readFileSync(aFile, 'utf8'), aBefore, 'queue-e2e: its start does not touch the first one\'s state file');
    eq((await queue(B.url, 'Other')).entries, [], 'queue-e2e: the second instance does not see the first one\'s entries');
    eq((await queue(A.url, 'Other')).entries.find(e => e.queueId === ra.body?.queueId)?.status, 'queued', 'queue-e2e: the first one\'s entry is still queued');
    await release(A.url, 'Other');
    eq((await enqueue(A.url, 'Other', [{ op: 'add', title: 'A directly' }], CLI)).status, 200, 'queue-e2e: CONTROL a direct write in A');
    eq(count(read('Other'), '### A-post\n'), 1, 'queue-e2e: the first one\'s entry was written by the first instance');
  }

  // ── While the pause is on, the tick executes nothing ──
  // B has a tick of 100 ms. During the pause the entry must stay queued and the file untouched
  // through many ticks; when it is released the tick writes the entry without any other write.
  {
    eq((await pause(B.url, 'Café', 600, 'queue-test-b-holder')).status, 200, 'queue-e2e: CONTROL Café is paused in B');
    const r = await enqueue(B.url, 'Café', [{ op: 'add', title: 'Tick-post' }]);
    eq(r.status, 202, 'queue-e2e: CONTROL the entry is queued in B');
    const planBefore = read('Café');
    await new Promise<void>(res => setTimeout(res, 1500));
    eq([(await queue(B.url, 'Café')).entries.find(e => e.queueId === r.body?.queueId)?.status, read('Café') === planBefore], ['queued', true],
      'queue-e2e: while the pause is on the entry is queued and the file untouched through many ticks');
    await release(B.url, 'Café', 'queue-test-b-holder');
    truthy(await waitFor(() => read('Café').includes('### Tick-post\n')), 'queue-e2e: when the pause is released the tick writes the entry without any other write');
    eq((await queue(B.url, 'Café')).entries.find(e => e.queueId === r.body?.queueId)?.status, 'written', 'queue-e2e: ...and the entry is written');
  }

  // ── A pause that ran out: the entry is never executed ──
  // The commit may still be going on, with PLAN.md set aside.
  {
    const status = async (id) => (await queue(B.url, 'Café')).entries.find(e => e.queueId === id);
    eq((await pause(B.url, 'Café', 1, 'queue-test-ttl-holder')).status, 200, 'queue-e2e: CONTROL Café is paused in B for 1 s');
    const r = await enqueue(B.url, 'Café', [{ op: 'add', title: 'TTL-post' }]);
    eq(r.status, 202, 'queue-e2e: CONTROL the entry is queued in B');
    const planBefore = read('Café');
    const done = await waitFor(async () => (await status(r.body?.queueId))?.status !== 'queued');
    truthy(done, 'queue-e2e: CONTROL the entry reached a final state after that');
    await new Promise<void>(res => setTimeout(res, 500));
    const e = await status(r.body?.queueId);
    eq([e?.status, e?.error?.reason], ['failed', 'pause-expired'], 'queue-e2e: a pause that ran out → the entry is failed with pause-expired');
    eq(read('Café'), planBefore, 'queue-e2e: ...and the file is untouched');
    await release(B.url, 'Café', 'queue-test-ttl-holder');
    eq((await enqueue(B.url, 'Café', [{ op: 'add', title: 'After expiry' }], CLI)).status, 200, 'queue-e2e: CONTROL a direct write afterwards');
    eq([(await status(r.body?.queueId))?.status, count(read('Café'), '### TTL-post\n')], ['failed', 0],
      'queue-e2e: a resume afterwards does not bring the entry back');
  }
  // Two holders: one runs out, the other releases. The pause had one that ran out, so the
  // entry is not executed when the last holder releases it either.
  {
    const status = async (id) => (await queue(B.url, 'Café')).entries.find(e => e.queueId === id);
    // The long holder first: then the short one belongs to the same pause however slow the
    // calls are.
    eq((await pause(B.url, 'Café', 600, 'queue-test-long-holder')).status, 200, 'queue-e2e: CONTROL the first holder, 600 s');
    eq((await pause(B.url, 'Café', 1, 'queue-test-card-holder')).status, 200, 'queue-e2e: CONTROL the second holder, 1 s');
    const r = await enqueue(B.url, 'Café', [{ op: 'add', title: 'Two-owners-post' }]);
    eq(r.status, 202, 'queue-e2e: CONTROL the entry is queued with two holders');
    const planBefore = read('Café');
    const en = await waitFor(async () => (await api(B.url, 'GET', `/api/pause/${enc('Café')}`)).body?.holders === 1);
    truthy(en, 'queue-e2e: CONTROL the short holder ran out, the long one still pauses');
    eq((await status(r.body?.queueId))?.status, 'queued', 'queue-e2e: CONTROL the entry waits while the long holder pauses');
    await release(B.url, 'Café', 'queue-test-long-holder');
    await new Promise<void>(res => setTimeout(res, 500));
    const e = await status(r.body?.queueId);
    eq([e?.status, e?.error?.reason], ['failed', 'pause-expired'], 'queue-e2e: a pause where one holder ran out does not execute the entry when the last holder releases it');
    eq(read('Café'), planBefore, 'queue-e2e: ...and the file is untouched');
  }
  // The same, but released with `wahss resume --all` (DELETE without a holder).
  {
    eq((await pause(B.url, 'Café', 600, 'queue-test-long-holder')).status, 200, 'queue-e2e: CONTROL the long holder (resume --all)');
    eq((await pause(B.url, 'Café', 1, 'queue-test-card-holder')).status, 200, 'queue-e2e: CONTROL the short holder (resume --all)');
    const r = await enqueue(B.url, 'Café', [{ op: 'add', title: 'All-owners-post' }]);
    eq(r.status, 202, 'queue-e2e: CONTROL the entry is queued (resume --all)');
    const planBefore = read('Café');
    truthy(await waitFor(async () => (await api(B.url, 'GET', `/api/pause/${enc('Café')}`)).body?.holders === 1),
      'queue-e2e: CONTROL the short holder ran out (resume --all)');
    eq((await api(B.url, 'DELETE', `/api/pause/${enc('Café')}`)).status, 200, 'queue-e2e: CONTROL resume --all');
    await new Promise<void>(res => setTimeout(res, 500));
    const e = (await queue(B.url, 'Café')).entries.find(x => x.queueId === r.body?.queueId);
    eq([e?.status, e?.error?.reason], ['failed', 'pause-expired'], 'queue-e2e: resume --all after one holder ran out does not execute the entry');
    eq(read('Café'), planBefore, 'queue-e2e: ...and the file is untouched');
  }
  await killed(B);
} catch (e) {
  failed++;
  console.log(`FAIL  queue-e2e threw: ${e.stack || e}`);
} finally {
  for (const proc of servers) { try { proc.kill('SIGKILL'); } catch { /* already dead */ } }
  try { rmSync(dir, { recursive: true, force: true }); } catch { }
}

console.log(`\nwrite-queue-e2e-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
