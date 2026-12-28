// The MCP server: bin/wahss-mcp.mjs as a real process, spoken to in raw JSON-RPC over stdio,
// so that `clientInfo` can be anything and every line on stdout can be checked against the
// protocol.
//
// Part A: units. The operation builders, the field sets against APPLY_OP_FIELDS (equal, not
// only included), enum values, the writer mapping and the deadline per call.
//
// Part B: stub servers for the transport. Lock, pause, 409, 5xx, a broken connection, a closed
// port, an empty edit and the write queue. Every write is counted: a POST that was sent again
// would be a duplicate.
//
// Part C: a real server on a temporary config. The whole chain from create to archive, the
// writer per host in the card history, rejections that leave the file untouched, locks, the
// queue under a real pause, and the size of the list_cards response.
//
// Ports come from `listen(0)` and every child process is killed in `finally`. Waiting is
// measured against time limits, never a number of rounds.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { DEFAULT_BASE_URL } from '../bin/lib/client-rules.ts';
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { APPLY_OP_FIELDS } from './apply.ts';
import { emptySections } from './board-hints.ts';
import { CLIENT_WRITERS } from './card-history.ts';
import { VALID_TYPES, VALID_PRIORITIES, VALID_SIZES, VALID_ASSIGNED } from './board-rules.ts';
import {
  TOOL_INPUTS, buildAddOp, buildEditOp, buildCommentOp, buildMoveOp, buildHeaderOp, hiddenHeaderLines, clientHeaderFor, LIST_CARDS_MAX_BYTES,
} from '../bin/lib/mcp-tools.ts';
import { newCall, budgetFromEnv } from '../bin/lib/mcp-http.ts';
import { loadBoardSkills, SERVER_INSTRUCTIONS } from '../bin/lib/mcp-skills.ts';
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const SERVER = resolve(REPO_ROOT, 'server/index.ts');
const MCP_BIN = resolve(REPO_ROOT, 'bin/wahss-mcp.mjs');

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
const sorted = a => [...a].sort();
const sleep = ms => new Promise<void>(r => setTimeout(r, ms));

function freePort() {
  return new Promise<any>(r => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = (probe.address() as AddressInfo);
      probe.close(() => r(port));
    });
  });
}

const WAIT_LIMIT_MS = 120_000;
async function waitFor(condition, limitMs = WAIT_LIMIT_MS) {
  const end = Date.now() + limitMs;
  for (;;) {
    let value = null;
    try { value = await condition(); } catch { /* not up yet */ }
    if (value || Date.now() >= end) return value;
    await sleep(100);
  }
}

// ── An MCP client over stdio ──
// Every line on stdout from every MCP process must be a JSON object with jsonrpc "2.0", so a
// stray `console.log` in any of its modules fails here. HOME is empty, or ~/.wahss/skills and
// instructions.md would replace the ones that ship.
const home = mkdtempSync(resolve(tmpdir(), 'wahss-mcp-home-'));
process.env.HOME = home;
const children = [];
const stdoutViolations = [];
async function startMcp({ url, clientName, env = {} }) {
  const p = spawn('node', [MCP_BIN], {
    env: { ...process.env, WAHSS_URL: url, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(p);
  let buf = '';
  let stderr = '';
  const waiting = new Map();
  p.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m = null;
      try { m = JSON.parse(line); } catch { /* caught below */ }
      if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') { stdoutViolations.push(line); continue; }
      if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    }
  });
  p.stderr.on('data', d => { stderr += d; });
  let next = 0;
  const request = (method, params) => new Promise<any>((res, rej) => {
    const id = ++next;
    const t = setTimeout(() => { waiting.delete(id); rej(new Error(`${method}: no response within 60 s`)); }, 60_000);
    waiting.set(id, m => { clearTimeout(t); res(m); });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const init = await request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: clientName, version: '1.0.0' },
  });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const call = async (name, args) => {
    const answer = await request('tools/call', { name, arguments: args });
    if (answer.error) throw new Error(`${name}: JSON-RPC error ${JSON.stringify(answer.error)}`);
    return answer.result;
  };
  return { init, request, call, stderr: () => stderr, close: () => { p.stdin.end(); } };
}

const sc = r => r.structuredContent || {};
const text = r => (r.content || []).map(c => c.text).join('');

// ── Stub server ──

async function startStub(handler) {
  const log = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      log.push({ method: req.method, path: req.url, headers: req.headers, body });
      handler(req, res, body, log);
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return {
    url, log,
    posts: () => log.filter(l => l.method === 'POST').length,
    close: () => new Promise<void>(r => { srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

const json = (res, status, obj) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const STUB_BOARD = {
  project: 'Stub', locks: [], due: [], recentTerminalEvents: [],
  columns: [{ id: 'backlog', name: 'Backlog', cards: [{ id: 'card-1', title: 'Card one', isHeader: false }] }],
};
// A stub that answers reads as the server does and lets `onPost` decide how a write ends.
// `board` replaces the board, `pause` ({expiresAt}) makes the project paused, and `queue` is
// the queue's summary.
function stubWith(onPost, { board = STUB_BOARD, pause = null, queue = { queued: 0, failed: [] } }: { board?: any; pause?: any; queue?: any; } = {}) {
  return startStub((req, res, body, log) => {
    if (req.method === 'GET' && req.url === '/api/projects') return json(res, 200, { projects: [{ name: 'Stub' }], allowedHtmlTags: [] });
    if (req.method === 'GET' && req.url.startsWith('/api/board/')) return json(res, 200, board);
    if (req.method === 'GET' && req.url.startsWith('/api/pause/')) {
      return json(res, 200, { project: 'Stub', paused: Boolean(pause), expiresAt: pause ? pause.expiresAt : null, holders: pause ? 1 : 0 });
    }
    if (req.method === 'GET' && req.url.startsWith('/api/queue/')) {
      return json(res, 200, { project: 'Stub', paused: Boolean(pause), expiresAt: pause ? pause.expiresAt : null, queue, entries: [] });
    }
    if (req.method === 'POST') return onPost(req, res, body, log);
    return json(res, 404, { error: 'the stub does not know the call' });
  });
}

const dir = mkdtempSync(resolve(tmpdir(), 'wahss-mcp-test-'));
let server = null;
const stubs = [];

try {
  // ── Part A: units ──
  {
    // null and undefined are dropped: a null passed on as `body` would delete the card's body.
    eq(buildEditOp('x', { title: 'New', body: null, type: undefined, value: null, appendBody: null }),
      { op: 'edit', id: 'x', title: 'New' }, 'builder: edit only takes fields whose value has the right type');
    eq(buildAddOp({ title: 'T', body: null, column: undefined, index: null, planned: null }),
      { op: 'add', title: 'T' }, 'builder: add drops null and undefined');
    eq(buildMoveOp('x', { column: 'doing', withCards: null, index: '2' }),
      { op: 'move', id: 'x', column: 'doing' }, 'builder: move drops the wrong type (index as a string) and null');
    eq(buildEditOp('x', { body: '' }), { op: 'edit', id: 'x', body: '' }, 'builder: an empty string is a value (it clears), not a missing one');
    eq(buildEditOp('x', {}), null, 'builder: an empty edit gives no operation');
    eq(buildEditOp('x', { body: null, title: undefined }), null, 'builder: an edit with only null gives no operation');

    // Equal to the fields of apply, since a check for "included" would let a lost field
    // through.
    const field = s => Object.keys(s.shape).filter(k => k !== 'project' && k !== 'id');
    eq(sorted(field(TOOL_INPUTS.create)), sorted(APPLY_OP_FIELDS.add.filter(f => f !== 'op' && f !== 'ref')),
      'set: create_card = the add operation\'s fields except op and ref');
    eq(sorted([...new Set([...field(TOOL_INPUTS.edit), ...field(TOOL_INPUTS.move), ...field(TOOL_INPUTS.comment), ...field(TOOL_INPUTS.checklist)])]),
      sorted(APPLY_OP_FIELDS.edit.filter(f => f !== 'op' && f !== 'id')),
      'set: edit_card, move_card, comment_card and edit_checklist together = the edit operation\'s fields except op and id');
    eq(sorted(field(TOOL_INPUTS.checklist)), ['deleteItem', 'item', 'itemDone', 'itemKey'], 'set: edit_checklist only takes the checklist\'s fields');
    eq(sorted(field(TOOL_INPUTS.comment)), ['comment', 'commentKey', 'deleteComment'], 'set: comment_card only takes the comment fields');
    truthy(!field(TOOL_INPUTS.edit).some(f => /comment/i.test(f)), 'set: edit_card takes no comment fields');
    eq(buildCommentOp('x', { comment: 'T', commentKey: null, title: 'y', author: 'human' }), { op: 'edit', id: 'x', comment: 'T' }, 'builder: comment only takes its own fields and drops null');
    eq(buildCommentOp('x', {}), null, 'builder: an empty comment gives no operation');
    eq(sorted(APPLY_OP_FIELDS.move), sorted(APPLY_OP_FIELDS.edit), 'CONTROL: the move operation has the same fields as edit');
    eq(field(TOOL_INPUTS.archive), [], 'set: archive_card takes no fields besides project and id');
    eq(sorted(field(TOOL_INPUTS.createHeader)), sorted(APPLY_OP_FIELDS.header.filter(f => f !== 'op' && f !== 'ref')),
      'set: create_header = the header operation\'s fields except op and ref');
    eq(field(TOOL_INPUTS.deleteHeader), [], 'set: delete_header takes no fields besides project and id');
    eq(buildHeaderOp({ title: 'R', column: 'backlog', index: 2, position: null, section: 'x' }),
      { op: 'header', title: 'R', column: 'backlog', index: 2 }, 'builder: header only takes its own fields and drops null');
    eq([hiddenHeaderLines('### R\n- **Id:** h:r\n'), hiddenHeaderLines('### R\n- **Id:** h:r\n<!--\n  note\n-->\n\n')], [0, 3],
      'hidden lines: the Id line and blank lines do not count');
    truthy(Object.keys(TOOL_INPUTS.edit.shape).includes('id') && Object.keys(TOOL_INPUTS.move.shape).includes('id')
      && Object.keys(TOOL_INPUTS.archive.shape).includes('id'), 'set: edit, move and archive take a card id');

    // The enum values come from board-rules.ts.
    const enumAv = s => s.unwrap().options;
    eq(enumAv(TOOL_INPUTS.create.shape.type), VALID_TYPES, 'enum: type = VALID_TYPES');
    // Value takes the Swedish words too. They are literal here, so that a word removed from the
    // server's table fails.
    eq(enumAv(TOOL_INPUTS.create.shape.value), [...VALID_PRIORITIES, 'hög', 'medel', 'låg'], 'enum: value = VALID_PRIORITIES and the Swedish words');
    eq(enumAv(TOOL_INPUTS.create.shape.size), VALID_SIZES, 'enum: size = VALID_SIZES');
    // Assigned is not an enum: each project names its own people and agents, and the server checks
    // the value (team-e2e-test.ts). The description says where they are listed.
    for (const [name, field] of Object.entries({ create: TOOL_INPUTS.create.shape.assigned, edit: TOOL_INPUTS.edit.shape.assigned })) {
      eq([...VALID_ASSIGNED, 'människa', 'codex', 'Kim Berg'].filter(v => !field.safeParse(v).success), [], `schema: assigned in ${name} takes an id or a name`);
      eq([...VALID_ASSIGNED, 'team', 'wahssboard_list_projects'].filter(w => !field.description?.includes(w)), [], `schema: assigned in ${name} says where the people and agents are listed`);
    }
    eq([TOOL_INPUTS.create.shape.assigned, TOOL_INPUTS.edit.shape.assigned].map(f => f.safeParse('').success), [false, true], 'schema: "" clears assigned in edit only');
    truthy(!TOOL_INPUTS.create.shape.type.safeParse('').success, 'schema: "" (clear) is not accepted in create');
    truthy(TOOL_INPUTS.edit.shape.type.safeParse('').success, 'schema: "" (clear) is accepted in edit');
    truthy(!TOOL_INPUTS.edit.shape.body.safeParse(null).success, 'schema: null is rejected for body');
    truthy(TOOL_INPUTS.create.shape.index.safeParse(1).success && !TOOL_INPUTS.create.shape.index.safeParse(0).success,
      'schema: index starts at 1');

    // Only claude-code is cli, everything else is chat.
    eq(clientHeaderFor('claude-code'), 'cli', 'writer: claude-code → cli');
    eq(clientHeaderFor('claude-ai'), 'chat', 'writer: claude-ai (Chat) → chat');
    eq(clientHeaderFor('local-agent-mode-wahss'), 'chat', 'writer: local-agent-mode-* (Cowork) → chat');
    eq(clientHeaderFor('someone-other'), 'chat', 'writer: an unknown host → chat');
    eq(clientHeaderFor(undefined), 'chat', 'writer: no clientInfo → chat');
    for (const name of ['claude-code', 'claude-ai', 'local-agent-mode-x', 'unknown', undefined]) {
      truthy(Object.hasOwn(CLIENT_WRITERS, clientHeaderFor(name)),
        `writer: the header for ${name} is a client the server knows (in CLIENT_WRITERS)`);
    }

    // The budget: only digits count.
    eq(budgetFromEnv({}), 45_000, 'budget: default 45 s');
    eq(budgetFromEnv({ WAHSS_MCP_BUDGET_MS: '1200' }), 1200, 'budget: the setting for tests is read');
    eq(budgetFromEnv({ WAHSS_MCP_BUDGET_MS: '' }), 45_000, 'budget: an empty string gives the default');
    eq(budgetFromEnv({ WAHSS_MCP_BUDGET_MS: '12s' }), 45_000, 'budget: rubbish gives the default');

    // Two calls with time between them get a deadline each. Load can only increase the
    // distance.
    const a = newCall({ baseUrl: 'x', clientHeader: 'chat', budgetMs: 1000 });
    await sleep(300);
    const b = newCall({ baseUrl: 'x', clientHeader: 'chat', budgetMs: 1000 });
    truthy(b.deadline - a.deadline >= 250, `deadline: per call (distance ${b.deadline - a.deadline} ms)`);
  }

  // ── Part B: stub servers ──
  {
    // The deadline per tool call through the whole process: one call now, and one when more
    // than the budget has passed. Started first, so the wait runs alongside the rest of part
    // B.
    const DL_BUDGET = 8000;
    const dlStub = await stubWith((req, res) => json(res, 500, {}));
    stubs.push(dlStub);
    const dlMcp = await startMcp({ url: dlStub.url, clientName: 'claude-ai', env: { WAHSS_MCP_BUDGET_MS: String(DL_BUDGET) } });
    const dlStart = Date.now();
    const dl1 = await dlMcp.call('wahssboard_list_projects', {});
    eq(dl1.isError, false, 'deadline: the first call succeeds');

    // 423 without a pause: locked, not an error.
    {
      const s = await stubWith((req, res) => json(res, 423, { error: 'the card is locked', lock: { locker: 'ui-panel', expiresAt: Date.now() + 60_000 } }));
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const r = await m.call('wahssboard_edit_card', { project: 'Stub', id: 'card-1', prependBody: 'x' });
      eq([sc(r).outcome, sc(r).reason, r.isError], ['not-written', 'locked', false], 'stub 423 lock: not-written/locked with isError false');
      eq(sc(r).lockedBy, 'ui-panel', 'stub 423 lock: the holder in the response');
      truthy(/^NOT SAVED/.test(text(r)), 'stub 423 lock: the text starts with NOT SAVED');
      eq(s.posts(), 1, 'stub 423 lock: exactly one POST');
      m.close();
    }

    // 423 with a pause: paused at once. One POST, and the pause is not polled.
    {
      const expires = Date.now() + 90_000;
      const s = await stubWith((req, res) => json(res, 423, { error: 'Stub is paused', pause: { project: 'Stub', expiresAt: expires } }));
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const r = await m.call('wahssboard_create_card', { project: 'Stub', title: 'New' });
      eq([sc(r).outcome, sc(r).reason, r.isError], ['not-written', 'paused', false], 'stub 423 pause: not-written/paused with isError false');
      eq(sc(r).expiresAt, new Date(expires).toISOString(), 'stub 423 pause: expiresAt from the server\'s response');
      eq(s.posts(), 1, 'stub 423 pause: exactly one POST');
      eq(s.log.filter(l => l.path.startsWith('/api/pause')).length, 0, 'stub 423 pause: the pause is not polled');
      eq(s.log.filter(l => l.headers['x-wahss-pause-wait']).length, 0, 'stub 423 pause: X-Wahss-Pause-Wait is never sent');
      m.close();
    }

    // ── The write queue ──

    // 202: queued, never written. One POST with X-Wahss-Defer, the queue id and the end of the
    // pause from the server's response, and the notices in it reach the caller.
    {
      const expires = Date.now() + 120_000;
      const queueId = 'a1b2c3d4e5f6a7b8c9d0e1f2';
      const shrank = 'the card body shrank by 312 characters on "Card one" (400 → 88, 88 characters left).';
      const s = await stubWith((req, res) => json(res, 202, {
        project: 'Stub', queued: true, queueId, pause: { project: 'Stub', expiresAt: expires }, notices: [shrank],
      }), { queue: { queued: 1, failed: [] } });
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const r = await m.call('wahssboard_edit_card', { project: 'Stub', id: 'card-1', body: 'card' });
      eq([sc(r).outcome, r.isError], ['queued', false], 'stub 202: edit gives queued with isError false, never written');
      eq(sc(r).queueId, queueId, 'stub 202: queueId from the server\'s response');
      eq(sc(r).expiresAt, new Date(expires).toISOString(), 'stub 202: the pause\'s expiresAt from the server\'s response');
      eq(sc(r).card?.id, 'card-1', 'stub 202: the card to change is in the response');
      truthy(/^QUEUED, NOT SAVED YET/.test(text(r)) && /under queue/.test(text(r)),
        'stub 202: the text says queued, not written, and where the outcome is shown');
      truthy((sc(r).notices || []).includes(shrank), 'stub 202: the server\'s notice in the 202 reaches the response');
      truthy(text(r).includes('312 characters'), 'stub 202: the notice is in the text');
      eq(sc(r).queue, { queued: 1 }, 'stub 202: the queue\'s summary comes with the response');
      truthy(/1 queued change is waiting/.test(text(r)), 'stub 202: the queue\'s summary is in the text');
      eq(s.posts(), 1, 'stub 202: exactly one POST');
      const post = s.log.find(l => l.method === 'POST');
      eq(post?.headers['x-wahss-defer'], '1', 'stub 202: the apply POST carries X-Wahss-Defer: 1');
      eq(s.log.filter(l => l.method === 'GET' && l.headers['x-wahss-defer']).length, 0, 'stub 202: the reads do not carry X-Wahss-Defer');
      const created = await m.call('wahssboard_create_card', { project: 'Stub', title: 'Queued card' });
      eq([sc(created).outcome, created.isError], ['queued', false], 'stub 202: create gives queued');
      truthy(/gets its id when it is saved/.test(text(created)), 'stub 202: create says that the card gets its id only when it is written');
      m.close();
    }

    // A failed queued write is shown with its reason and what it would have done; an empty
    // queue is left out. The entry is HISTORY and stands in every response for the project for
    // a day, also in the response to the retry itself. So the server's plain "send it again"
    // must never reach the caller, or it gives one duplicate per call. Instead: check first,
    // and who sent it and when.
    {
      const t = Date.now() - 60_000;
      const MISTAKE = {
        queueId: 'f00dfeed'.repeat(3), status: 'failed', writer: 'chat', enqueuedAt: t, finishedAt: t + 5000,
        ops: [{ op: 'add', title: 'Lost card' }],
        error: { reason: 'pause-expired', error: 'pausen gick ut innan commiten blev klar – skrivningen gjordes inte. Gör om den.' },
      };
      const LOCKED = {
        queueId: 'beefcafe'.repeat(3), status: 'failed', writer: 'chat', enqueuedAt: t, finishedAt: t + 5000,
        ops: [{ op: 'edit', id: 'card-1' }],
        error: { status: 423, error: 'the card is locked', lock: { locker: 'ui-panel' } },
      };
      const UNKNOWN = {
        queueId: 'deadbeef'.repeat(3), status: 'unknown', writer: 'cli', enqueuedAt: t, finishedAt: t + 5000,
        ops: [{ op: 'edit', id: 'card-1' }],
        error: { reason: 'restart', error: 'the server restarted in the middle of the run – the write may have landed. Check the card before a new attempt.' },
      };
      const queue = { queued: 0, failed: [MISTAKE, LOCKED, UNKNOWN] };
      const FAILED_HINT = 'This is about an EARLIER queued change, not this call. Send it again only if that has not already '
        + 'been done: first check with wahssboard_list_cards or wahssboard_show_card that the card or the text is missing.';
      const UNKNOWN_HINT = 'This is about an EARLIER queued change, not this call. It may have been saved. Check with '
        + 'wahssboard_list_cards or wahssboard_show_card before you send anything again.';
      const clock = new Date(t).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
      const s = await stubWith((req, res) => json(res, 200, { results: [{ id: 'card-1', title: 'Card one', column: 'backlog' }] }),
        { board: { ...STUB_BOARD, queue: queue }, queue: queue });
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const expected = [
        { queueId: MISTAKE.queueId, status: 'failed', writer: 'chat', enqueuedAt: new Date(t).toISOString(), finishedAt: new Date(t + 5000).toISOString(),
          ops: [{ op: 'add', title: 'Lost card' }], reason: 'pause-expired',
          error: 'pausen gick ut innan commiten blev klar – skrivningen gjordes inte.', hint: FAILED_HINT },
        { queueId: LOCKED.queueId, status: 'failed', writer: 'chat', enqueuedAt: new Date(t).toISOString(), finishedAt: new Date(t + 5000).toISOString(),
          ops: [{ op: 'edit', id: 'card-1' }], error: 'the card is locked', httpStatus: 423, lockedBy: 'ui-panel', hint: FAILED_HINT },
        { queueId: UNKNOWN.queueId, status: 'unknown', writer: 'cli', enqueuedAt: new Date(t).toISOString(), finishedAt: new Date(t + 5000).toISOString(),
          ops: [{ op: 'edit', id: 'card-1' }], reason: 'restart', error: UNKNOWN.error.error, hint: UNKNOWN_HINT },
      ];
      for (const [tools, args] of [
        ['wahssboard_list_cards', { project: 'Stub' }],
        ['wahssboard_show_card', { project: 'Stub', id: 'card-1' }],
        ['wahssboard_edit_card', { project: 'Stub', id: 'card-1', prependBody: 'x' }],
      ]) {
        const r = await m.call(tools, args);
        eq(sc(r).queue, { queued: 0, failed: expected }, `queue in the response: ${tools} carries the failed queued writes`);
        truthy(text(r).includes(`FAILED queued change f00dfeed (add "Lost card"; by chat, queued ${clock}) [pause-expired]: pausen gick ut`),
          `queue in the response: ${tools} says in the text what failed, by whom, when and why`);
        truthy(!/Gör om den\.|Send it again\./.test(text(r)) && !/Gör om den\.|Send it again\./.test(JSON.stringify(sc(r))),
          `queue in the response: ${tools} has no unconditional "send it again", neither in the text nor in structuredContent`);
        truthy(text(r).includes(FAILED_HINT), `queue in the response: ${tools} says that the entry is from before, and to check first`);
        truthy(text(r).includes(`UNKNOWN OUTCOME of queued change deadbeef (edit card-1; by cli, queued ${clock}) [restart]`) && text(r).includes(UNKNOWN_HINT),
          `queue in the response: ${tools} says of an unknown entry that it may have landed, so check before doing it again`);
      }
      m.close();

      // An empty queue: no queue field and no sentence about it.
      const empty = await stubWith((req, res) => json(res, 200, { results: [{ id: 'card-1', title: 'Card one', column: 'backlog' }] }),
        { board: { ...STUB_BOARD, queue: { queued: 0, failed: [] } } });
      stubs.push(empty);
      const m2 = await startMcp({ url: empty.url, clientName: 'claude-ai' });
      for (const [tools, args] of [
        ['wahssboard_list_cards', { project: 'Stub' }],
        ['wahssboard_edit_card', { project: 'Stub', id: 'card-1', prependBody: 'x' }],
      ]) {
        const r = await m2.call(tools, args);
        truthy(!('queue' in sc(r)) && !/The queue/.test(text(r)), `queue in the response: ${tools} leaves out an empty queue`);
      }
      m2.close();
    }

    // Emptied headings: move, edit and archive show the server's emptiedSections and work out
    // nothing themselves. Create does not show the field, like the CLI's add.
    {
      const emptied = [{ id: 'h:empty', title: 'Empty', column: 'backlog' }];
      // The heading is really empty, so a check of the MCP server's own would have found it.
      const columnsWithEmpty: any = [{ id: 'backlog', cards: [{ id: 'card-1', title: 'Card one', isHeader: false, raw: '### Card one\n' }, { id: 'h:empty', title: 'Empty', isHeader: true, raw: '### Empty\n' }] }];
      eq(emptySections(columnsWithEmpty).map(h => h.id), ['h:empty'], 'emptied heading: CONTROL the fixture\'s heading is empty');
      let field = emptied;
      const s = await stubWith((req, res) => json(res, 200, {
        results: [{ id: 'card-1', title: 'Card one', column: 'backlog' }], columns: columnsWithEmpty, emptiedSections: field,
      }));
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const tools = [
        ['wahssboard_move_card', { project: 'Stub', id: 'card-1', column: 'doing' }],
        ['wahssboard_edit_card', { project: 'Stub', id: 'card-1', title: 'Y' }],
        ['wahssboard_archive_card', { project: 'Stub', id: 'card-1' }],
      ];
      for (const [name, args] of tools) {
        field = emptied;
        eq(sc(await m.call(name, args)).emptiedSections, emptied, `emptied heading: ${name} carries the server's emptiedSections`);
        field = [];
        truthy(!('emptiedSections' in sc(await m.call(name, args))),
          `emptied heading: ${name}, an empty heading in columns but nothing emptied gives no key`);
      }
      field = emptied;
      truthy(!('emptiedSections' in sc(await m.call('wahssboard_create_card', { project: 'Stub', title: 'New' }))),
        'emptied heading: create does not show the field');
      m.close();
    }

    // A card not found during a pause: the file may be an older version, so do not create the
    // card again. Without a pause nothing is added.
    {
      const expires = Date.now() + 90_000;
      const s = await stubWith((req, res) => json(res, 200, {}), { pause: { expiresAt: expires } });
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      for (const tools of ['wahssboard_edit_card', 'wahssboard_show_card']) {
        const r = await m.call(tools, { project: 'Stub', id: 'card-missing', ...(tools === 'wahssboard_edit_card' ? { prependBody: 'x' } : {}) });
        eq(sc(r).reason, 'not-found', `K8 ${tools}: not-found`);
        truthy(/is committing.*after \d\d:\d\d.*do not create the card again/.test(sc(r).error || ''),
          `not found, ${tools}: the error mentions the pause`);
        eq([sc(r).paused, sc(r).expiresAt], [true, new Date(expires).toISOString()], `not found, ${tools}: paused and expiresAt in the response`);
      }
      eq(s.posts(), 0, 'not found: no POST for a card that is not found');
      m.close();

      const unpaused = await stubWith((req, res) => json(res, 200, {}));
      stubs.push(unpaused);
      const m2 = await startMcp({ url: unpaused.url, clientName: 'claude-ai' });
      const r = await m2.call('wahssboard_edit_card', { project: 'Stub', id: 'card-missing', prependBody: 'x' });
      truthy(sc(r).reason === 'not-found' && !/pausat/.test(sc(r).error || '') && !('paused' in sc(r)),
        'not found, CONTROL: without a pause nothing is added and no paused');
      m2.close();
    }

    // The reads say that what was read may be an older version, and that body should wait.
    {
      const expires = Date.now() + 90_000;
      const s = await stubWith((req, res) => json(res, 200, {}), { pause: { expiresAt: expires } });
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      for (const [tools, args] of [['wahssboard_list_cards', { project: 'Stub' }], ['wahssboard_show_card', { project: 'Stub', id: 'card-1' }]]) {
        const r = await m.call(tools, args);
        eq([r.isError, sc(r).paused, sc(r).expiresAt], [false, true, new Date(expires).toISOString()], `pause in a read: ${tools} carries paused and expiresAt`);
        truthy(/older version/.test(text(r)) && /prependBody is safe/.test(text(r)) && /wait with body/.test(text(r)),
          `pause in a read: ${tools} says that what was read may be older and that body should wait`);
      }
      m.close();

      const unpaused = await stubWith((req, res) => json(res, 200, {}));
      stubs.push(unpaused);
      const m2 = await startMcp({ url: unpaused.url, clientName: 'claude-ai' });
      const r = await m2.call('wahssboard_list_cards', { project: 'Stub' });
      truthy(!('paused' in sc(r)) && !/PAUSED/.test(text(r)), 'pause in a read, CONTROL: a project without a pause gives no paused');
      m2.close();
    }

    // 423 with a pause and queueFull: paused, with one POST.
    {
      const expires = Date.now() + 90_000;
      const s = await stubWith((req, res) => json(res, 423, {
        error: 'Stub is paused and the write queue is full', pause: { project: 'Stub', expiresAt: expires }, queueFull: true,
      }));
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const r = await m.call('wahssboard_create_card', { project: 'Stub', title: 'Full queue' });
      eq([sc(r).outcome, sc(r).reason, sc(r).queueFull, r.isError], ['not-written', 'paused', true, false], 'stub full queue: not-written/paused with queueFull');
      truthy(/queue is full/.test(text(r)), 'stub full queue: the text says that the queue is full');
      eq(s.posts(), 1, 'stub full queue: exactly one POST');
      m.close();
    }

    // 409: conflict with one POST.
    {
      const s = await stubWith((req, res) => json(res, 409, { error: 'the file was changed by someone else' }));
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const r = await m.call('wahssboard_move_card', { project: 'Stub', id: 'card-1', column: 'doing' });
      eq([sc(r).outcome, sc(r).reason, r.isError], ['not-written', 'conflict', true], 'stub 409: not-written/conflict with isError true');
      eq(s.posts(), 1, 'stub 409: exactly one POST, no retries');
      m.close();
    }

    // A POST cut off after the body was received: unknown, never a retry.
    {
      const s = await stubWith(req => { req.socket.destroy(); });
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const r = await m.call('wahssboard_create_card', { project: 'Stub', title: 'Maybe' });
      eq([sc(r).outcome, r.isError], ['unknown', true], 'stub cut off: the outcome is unknown, not "nothing was written"');
      truthy(/show_card/.test(text(r)), 'stub cut off: the response says to check before trying again');
      eq(s.posts(), 1, 'stub cut off: exactly one POST');
      m.close();
    }

    // The POST is received but never answered. The outcome is unknown, since the server may
    // have written and a retry would be a duplicate, and the response comes within the budget.
    // The limit has a wide margin: load can only slow the right code down within it, never
    // make a hanging one answer.
    {
      const HANG_BUDGET = 9000;
      const s = await stubWith(() => { /* never answers */ });
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai', env: { WAHSS_MCP_BUDGET_MS: String(HANG_BUDGET) } });
      const t0 = Date.now();
      const limit = sleep(HANG_BUDGET + 5000).then(() => null);
      const r = await Promise.race([m.call('wahssboard_create_card', { project: 'Stub', title: 'Hangs' }), limit]);
      const ms = Date.now() - t0;
      truthy(r !== null, `hanging POST: a response within the budget and margin (${ms} ms, limit ${HANG_BUDGET + 5000} ms)`);
      if (r) {
        eq([sc(r).outcome, sc(r).reason, r.isError], ['unknown', 'timeout', true], 'hanging POST: unknown/timeout with isError true, never not-written');
        truthy(/did not answer in time/.test(text(r)) && /MAY have been saved/.test(text(r)), 'hanging POST: the text says that the time limit passed and that the write may have landed');
        truthy(!/broke/.test(text(r)) && !/\(23\)/.test(text(r)), 'hanging POST: the text does not say "cut off" or DOMException\'s code 23');
      }
      eq(s.posts(), 1, 'hanging POST: exactly one POST');
      m.close();
    }

    // A read that is never answered: the text says that the time limit passed.
    {
      const s = await startStub(() => { /* never answers */ });
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai', env: { WAHSS_MCP_BUDGET_MS: '9000' } });
      const r = await m.call('wahssboard_list_projects', {});
      eq([sc(r).outcome, sc(r).reason, r.isError], ['not-read', 'unavailable', true], 'hanging GET: not-read/unavailable');
      truthy(/no answer in \d+ ms/.test(text(r)) && !/\(23\)/.test(text(r)), 'hanging GET: the text says that the time limit passed, not code 23');
      // The stub counts the attempts that reached it. Under heavy load one can time out before
      // it connects, so load can only lower the number. So check that it retries and that the
      // limit holds, not an exact number.
      truthy(s.log.length >= 2 && s.log.length <= 3, `hanging GET: retries within the limit of three attempts (got ${s.log.length})`);
      m.close();
    }

    // 5xx on a POST: unknown with one POST. 5xx on a GET is retried.
    {
      let getError = 1;
      const s = await startStub((req, res) => {
        if (req.method === 'GET' && req.url === '/api/projects') {
          if (getError-- > 0) return json(res, 503, { error: 'temporary' });
          return json(res, 200, { projects: [{ name: 'Stub' }], allowedHtmlTags: [] });
        }
        if (req.method === 'POST') return json(res, 500, { error: 'crashed' });
        return json(res, 404, {});
      });
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const r = await m.call('wahssboard_create_card', { project: 'Stub', title: 'Maybe' });
      eq([sc(r).outcome, sc(r).reason], ['unknown', 'server-error'], 'stub 5xx: a POST with 500 gives an unknown outcome');
      eq(s.posts(), 1, 'stub 5xx: exactly one POST');
      eq(s.log.filter(l => l.method === 'GET' && l.path === '/api/projects').length, 2, 'stub 5xx: a GET with 503 is retried');
      m.close();
    }

    // Another program on the port. A redirect is not followed: it would get the card's text.
    {
      const elsewhere = await startStub((_req, res) => json(res, 200, { projects: [{ name: 'Stub' }] }));
      stubs.push(elsewhere);
      const redirect = (req, res) => { res.writeHead(307, { Location: `${elsewhere.url}${req.url}` }); res.end(); };
      const html = (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Hello</h1>'); };
      const missing = (_req, res) => { res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('<h1>Not found</h1>'); };
      const foreign = (r, outcome, label) => {
        eq([sc(r).outcome, sc(r).reason, r.isError], [outcome, 'wrong-address', true], `${label}: ${outcome}/wrong-address`);
        truthy(/another program than Wahssboard answered/.test(text(r)) && /setting Port/.test(text(r)), `${label}: the text says so, and names the setting Port (${text(r)})`);
      };
      for (const [name, handler] of [
        ['redirect', redirect], ['HTML', html], ['404 with HTML', missing], ['other JSON', (_req, res) => json(res, 200, { ok: true })],
      ] as [string, any][]) {
        const s = await startStub(handler);
        stubs.push(s);
        const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
        foreign(await m.call('wahssboard_list_projects', {}), 'not-read', `another program, ${name}`);
        foreign(await m.call('wahssboard_search_cards', { query: 'x' }), 'not-read', `another program, ${name}, search`);
        foreign(await m.call('wahssboard_create_card', { project: 'Stub', title: 'Secret' }), 'not-written', `another program, ${name}, create`);
        eq(s.posts(), 0, `another program, ${name}: no POST`);
        m.close();
      }
      // Only the write meets the other program.
      for (const [name, handler, outcome] of [['redirect', redirect, 'not-written'], ['404 with HTML', missing, 'not-written'], ['HTML', html, 'unknown']] as [string, any, string][]) {
        const s = await startStub((req, res) => (req.method === 'POST' ? handler(req, res) : json(res, 200, { projects: [{ name: 'Stub' }] })));
        stubs.push(s);
        const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
        foreign(await m.call('wahssboard_create_card', { project: 'Stub', title: 'Secret' }), outcome, `the write meets another program, ${name}`);
        eq(s.posts(), 1, `the write meets another program, ${name}: exactly one POST`);
        m.close();
      }
      eq(elsewhere.log.length, 0, 'redirect: nothing reached the other address');
    }

    // An address that cannot be used. An empty port is what Claude Desktop saves when the
    // field is cleared. Nothing is called there: a real server may listen on 5004.
    {
      for (const port of ['99999', '5004.5', 'abc', '0', '6000', '5004@example.com']) {
        const m = await startMcp({ url: `http://127.0.0.1:${port}`, clientName: 'claude-ai' });
        const r = await m.call('wahssboard_list_projects', {});
        eq([sc(r).outcome, sc(r).reason, r.isError], ['not-read', 'wrong-address', true], `port ${port}: not-read/wrong-address`);
        truthy(/cannot be used/.test(text(r)) && /setting Port/.test(text(r)) && !/Try again/.test(text(r)), `port ${port}: the text names the setting Port (${text(r)})`);
        m.close();
      }
      const m = await startMcp({ url: 'http://127.0.0.1:', clientName: 'claude-ai' });
      truthy(m.stderr().includes(`server ${DEFAULT_BASE_URL},`), `an empty port is the usual one (${m.stderr()})`);
      m.close();
    }

    // An empty edit fails without a call.
    {
      const s = await stubWith((req, res) => json(res, 200, { results: [{ id: 'card-1' }] }));
      stubs.push(s);
      const m = await startMcp({ url: s.url, clientName: 'claude-ai' });
      const r = await m.call('wahssboard_edit_card', { project: 'Stub', id: 'card-1' });
      eq([sc(r).outcome, r.isError], ['not-written', true], 'stub empty edit: not-written with isError true');
      eq(s.posts(), 0, 'stub empty edit: no POST was sent');
      m.close();
    }

    // loadBoardSkills in this process: a broken folder gives null and a line on stderr and
    // does not stop the start. The content is kept in memory, so a SKILL.md that changes after
    // the start is served as it was.
    {
      const root = mkdtempSync(resolve(tmpdir(), 'wahss-skills-test-'));
      try {
        const write = (rel, text) => { mkdirSync(dirname(resolve(root, rel)), { recursive: true }); writeFileSync(resolve(root, rel), text); };
        const original = readFileSync(resolve(REPO_ROOT, 'skills/board/SKILL.md'), 'utf8');
        write('ok/board/SKILL.md', original);
        write('broken/board/SKILL.md', '---\nname: other-name\n---\nfrontmatter without description, and the name does not match the folder\n');
        mkdirSync(resolve(root, 'symlinked/board'), { recursive: true });
        symlinkSync(resolve(root, 'ok/board/SKILL.md'), resolve(root, 'symlinked/board/SKILL.md'));
        for (const cases of ['broken', 'symlinked', 'missing']) {
          const lines = [];
          let k;
          try { k = await loadBoardSkills(m => lines.push(m), resolve(root, cases)); } catch (e) { k = `threw: ${e.message}`; }
          eq(k, null, `loadBoardSkills: ${cases} folder → null`);
          truthy(lines.some(r => r.includes('starts without them')), `loadBoardSkills: ${cases} folder → the line on stderr`);
          if (cases === 'symlinked') truthy(lines.some(r => r.includes('symlink')), 'loadBoardSkills: the symlink is refused by the reader itself, not only by O_NOFOLLOW');
        }
        const folder = await loadBoardSkills(() => {}, resolve(root, 'ok'));
        truthy(folder !== null, 'loadBoardSkills: a valid folder loads');
        const server = new McpServer({ name: 'wahssboard', version: '0' }, { instructions: SERVER_INSTRUCTIONS });
        folder.attach(server);
        const [client, serverSide] = InMemoryTransport.createLinkedPair();
        const answer = new Map();
        client.onmessage = m => { if ('id' in m) answer.get(m.id)?.(m); };
        await server.connect(serverSide);
        await client.start();
        let nr = 0;
        const query = (method, params) => new Promise<any>(res => { const id = ++nr; answer.set(id, res); void client.send({ jsonrpc: '2.0', id, method, params }); });
        await query('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        write('ok/board/SKILL.md', original + '\nChanged after the start.\n');
        const read = await query('resources/read', { uri: 'skill://board/SKILL.md' });
        eq([read.error?.message ?? null, read.result?.contents?.[0]?.text], [null, original], 'loadBoardSkills: SKILL.md changed after the start → the content from the start, no error');
        await server.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    // Texts of one's own in ~/.wahss replace the shipped ones completely, and a broken one
    // never falls back to them.
    {
      const url = `http://127.0.0.1:${await freePort()}`;
      const OWN = '---\nname: own\ndescription: My own.\n---\nMy own text.\n';
      const state = async (name: string, setUp: (wahss: string) => void) => {
        const HOME = resolve(home, name);
        const wahss = resolve(HOME, '.wahss');
        mkdirSync(wahss, { recursive: true });
        setUp(wahss);
        const m = await startMcp({ url, clientName: 'claude-ai', env: { HOME } });
        const skills = (await m.request('skills/list', {})).result?.skills?.map(k => k.uri) ?? null;
        const text = (await m.request('resources/read', { uri: 'skill://own/SKILL.md' })).result?.contents?.[0]?.text ?? null;
        m.close();
        return { skills, text, instr: m.init.result?.instructions ?? null, stderr: m.stderr() };
      };
      const file = (root: string, rel: string, text: string) => { mkdirSync(dirname(resolve(root, rel)), { recursive: true }); writeFileSync(resolve(root, rel), text); };

      let x = await state('both', w => { file(w, 'skills/own/SKILL.md', OWN); file(w, 'instructions.md', 'Do it like this.\n'); });
      eq([x.skills, x.text, x.instr], [['skill://own/SKILL.md'], OWN, 'Do it like this.'], 'own texts: replace the shipped ones completely, nothing is merged');
      eq(/skills|instructions/.test(x.stderr), false, 'own texts: nothing on stderr');
      x = await state('link', w => { file(w, '../other/own/SKILL.md', OWN); symlinkSync(resolve(w, '../other'), resolve(w, 'skills')); });
      eq([x.skills, x.instr], [['skill://own/SKILL.md'], SERVER_INSTRUCTIONS], 'own skills through a linked folder: they load, and the instructions are the shipped ones');
      x = await state('only-text', w => file(w, 'instructions.md', 'Do it like this.'));
      eq([x.skills, x.instr], [['skill://board/SKILL.md'], 'Do it like this.'], 'only own instructions: the skill is the shipped one');
      for (const [name, setUp] of [
        ['broken-skill', w => file(w, 'skills/board/SKILL.md', '---\nname: other\n---\n')],
        ['empty-skillfolder', w => mkdirSync(resolve(w, 'skills'))],
        ['dangling-skills', w => symlinkSync('/no/such', resolve(w, 'skills'))],
        ['skills-is-a-file', w => writeFileSync(resolve(w, 'skills'), '')],
      ] as [string, (w: string) => void][]) {
        x = await state(name, setUp);
        eq([x.skills ?? [], x.instr], [[], SERVER_INSTRUCTIONS], `${name}: no skill, never the shipped one`);
        if (name !== 'empty-skillfolder') truthy(x.stderr.includes(resolve(home, name, '.wahss/skills')), `${name}: stderr names the folder`);
      }
      for (const [name, setUp] of [
        ['instruction-is-a-folder', w => mkdirSync(resolve(w, 'instructions.md'))],
        ['dangling-instruction', w => symlinkSync('/no/such', resolve(w, 'instructions.md'))],
        ['empty-instruction', w => writeFileSync(resolve(w, 'instructions.md'), '\n')],
      ] as [string, (w: string) => void][]) {
        x = await state(name, setUp);
        eq([x.instr, x.skills], [null, ['skill://board/SKILL.md']], `${name}: no instructions, never the shipped ones`);
        truthy(x.stderr.includes(resolve(home, name, '.wahss/instructions.md')), `${name}: stderr names the file`);
      }
      // ~/.wahss itself: a link without a target, and a folder that cannot be read.
      for (const [name, setUp] of [
        ['dangling-wahss', w => { rmSync(w, { recursive: true }); symlinkSync('/no/such', w); }],
        ...(process.getuid?.() === 0 ? [] : [['unreadable-wahss', w => { file(w, 'instructions.md', 'Do it like this.'); chmodSync(w, 0); }]]),
      ] as [string, (w: string) => void][]) {
        x = await state(name, setUp);
        eq([x.instr, x.skills ?? []], [null, []], `${name}: neither instructions nor skills, never the shipped ones`);
        for (const f of ['instructions.md', 'skills']) truthy(x.stderr.includes(resolve(home, name, '.wahss', f)), `${name}: stderr names ${f}`);
        if (name === 'unreadable-wahss') chmodSync(resolve(home, name, '.wahss'), 0o700);
      }
      const long = 'å'.repeat(4097);
      x = await state('lang', w => file(w, 'instructions.md', long));
      eq([x.instr, /4097 characters/.test(x.stderr)], [long, true], 'instructions that are too long: served whole, with a warning');
    }

    // The texts about the outcomes follow the code: every reason that mcp-tools.ts has a
    // sentence for is in the skill, and never as an outcome. docs/mcp.md: docs-test.ts.
    {
      const code = readFileSync(resolve(REPO_ROOT, 'bin/lib/mcp-tools.ts'), 'utf8');
      const reasons = [...code.matchAll(/^ {4}case '([a-z-]+)':$/gm)].map(m => m[1]);
      eq([reasons.includes('locked'), reasons.includes('unreachable')], [true, true], 'CONTROL outcomes: the reasons are found in the code');
      const skill = readFileSync(resolve(REPO_ROOT, 'skills/board/SKILL.md'), 'utf8');
      eq(reasons.filter(s => !new RegExp(`\\| \`not-written\`, .*\`${s}\``).test(skill)), [], 'outcomes: the skill has every reason under not-written');
      eq(['written', 'queued', 'unknown', 'not-read'].filter(o => !skill.includes(`\`${o}\``)), [], 'outcomes: the skill has the other outcomes');
      eq(['queued', 'unknown', 'not-written', 'locked', 'paused', 'unreachable'].filter(o => !SERVER_INSTRUCTIONS.includes(`${o}:`)), [], 'outcomes: the instructions say what to do');
    }

    // A closed port: unreachable, while the handshake and the tool list work.
    {
      const port = await freePort();
      const m = await startMcp({ url: `http://127.0.0.1:${port}`, clientName: 'claude-ai' });
      eq(m.init.result?.serverInfo?.name, 'wahssboard', 'closed port: initialize still answers');
      const list = await m.request('tools/list', {});
      eq(sorted((list.result?.tools || []).map(t => t.name)), sorted([
        'wahssboard_list_projects', 'wahssboard_list_cards', 'wahssboard_show_card', 'wahssboard_create_card',
        'wahssboard_edit_card', 'wahssboard_move_card', 'wahssboard_archive_card', 'wahssboard_search_cards',
        'wahssboard_create_header', 'wahssboard_delete_header', 'wahssboard_comment_card', 'wahssboard_edit_checklist',
      ]), 'closed port: tools/list answers with the twelve tools');
      // The server sends its instructions in the handshake, below the length where hosts cut
      // them, and the skill board through the Skills extension, byte for byte from skills/.
      const instr = m.init.result?.instructions;
      eq([typeof instr, instr?.includes('prependBody'), instr?.length <= 4096], ['string', true, true], 'instructions: in the handshake, with the mandate, at most 4,096 characters');
      truthy(m.init.result?.capabilities?.extensions?.['io.modelcontextprotocol/skills'] !== undefined, 'skills: the extension is declared');
      const skills = (await m.request('skills/list', {})).result?.skills || [];
      eq(skills.map(k => [k.uri, k.frontmatter?.name]), [['skill://board/SKILL.md', 'board']], 'skills: skills/list gives the skill board');
      const file = (await m.request('resources/read', { uri: 'skill://board/SKILL.md' })).result?.contents?.[0]?.text;
      eq(file, readFileSync(resolve(REPO_ROOT, 'skills/board/SKILL.md'), 'utf8'), 'skills: SKILL.md is served unchanged');
      eq(m.stderr().includes('skill'), false, 'skills: no warnings about skills on stderr');
      const r = await m.call('wahssboard_create_card', { project: 'X', title: 'Y' });
      eq([sc(r).outcome, sc(r).reason, r.isError], ['not-written', 'unreachable', true], 'closed port: not-written/unreachable');
      truthy(/Start it with: wahss start\./.test(text(r)), 'closed port: the text says how to start the server');
      m.close();
    }

    // Annotations: the read tools are readOnly, archiving and editing are destructive.
    {
      const m = await startMcp({ url: 'http://127.0.0.1:1', clientName: 'claude-ai' });
      const tools = Object.fromEntries(((await m.request('tools/list', {})).result?.tools || []).map(t => [t.name, t]));
      eq(tools.wahssboard_list_cards?.annotations?.readOnlyHint, true, 'annotations: list_cards is readOnly');
      eq(tools.wahssboard_search_cards?.annotations?.readOnlyHint, true, 'annotations: search_cards is readOnly');
      eq(tools.wahssboard_delete_header?.annotations?.destructiveHint, true, 'annotations: delete_header is destructive');
      eq(tools.wahssboard_create_header?.annotations?.destructiveHint, false, 'annotations: create_header is not destructive');
      eq(tools.wahssboard_archive_card?.annotations?.destructiveHint, true, 'annotations: archive_card is destructive');
      eq(tools.wahssboard_create_card?.annotations?.destructiveHint, false, 'annotations: create_card is not destructive');
      truthy(!/<(strong|em|br|ul|li|code)>/.test(JSON.stringify(Object.values(tools).map(t => t.description))),
        'the descriptions do not list HTML tags (they are in allowedHtmlTags)');
      m.close();
    }

    // The deadline, second call: it still gets a budget of its own when more than one budget
    // has passed since the process started.
    const left = DL_BUDGET + 300 - (Date.now() - dlStart);
    if (left > 0) await sleep(left);
    const dl2 = await dlMcp.call('wahssboard_list_projects', {});
    eq([dl2.isError, (sc(dl2).projects || []).length], [false, 1],
      'deadline: a call more than a budget after the previous one gets a full budget');
    dlMcp.close();
  }

  // ── Part C: a real server ──
  const projDir = resolve(dir, 'MCP');
  const planPath = resolve(projDir, 'PLAN.md');
  const archivePath = resolve(projDir, 'PLAN-ARCHIVE.md');
  const bigDir = resolve(dir, 'Big');
  const bigPath = resolve(bigDir, 'PLAN.md');
  const configPath = resolve(dir, 'config.json');
  const stateDir = resolve(dir, 'logs');
  const historyPath = resolve(stateDir, 'card-history.jsonl');

  // The existing card has `- **Tillagd:**` on purpose: it is the file as it was before the
  // field names became English, and the language test below needs the line to turn into Added.
  const PLAN = [
    '# MCP – Plan', '',
    '## Backlog', '',
    '### Existing card', '- **Tillagd:** 2026-11-01', '- **Id:** 2026-11-01:existing-card', '',
    'Body that must stay.', '',
    '### Section', '- **Id:** h:section', '',
    '## Doing', '', '## Review', '', '## Done', '',
  ].join('\n') + '\n';

  // 150 cards of a realistic size: UUID ids, titles of about 70 characters, every field set on
  // every second card, and a long body that must NOT be included.
  const columns = ['Backlog', 'Doing', 'Review', 'Done', 'Waiting'];
  const big = ['# Big – Plan', ''];
  for (const [ki, k] of columns.entries()) {
    big.push(`## ${k}`, '');
    for (let i = 0; i < 30; i++) {
      const n = ki * 30 + i;
      big.push(`### Card ${n}: brewing times of the coffee machine after a restart and descaling`);
      big.push(`- **Id:** ${randomUUID()}`);
      if (n % 2 === 0) {
        big.push('- **Value:** high', '- **Size:** m', '- **Type:** bug', '- **Assigned:** code',
          '- **Added:** 2026-11-01', '- **Planned:** 2026-12-01', '- **Started:** 2026-11-02');
      }
      big.push('', 'Long body '.repeat(200), '');
    }
  }
  const BIG_PLAN = big.join('\n') + '\n';

  mkdirSync(projDir, { recursive: true });
  mkdirSync(bigDir, { recursive: true });
  writeFileSync(planPath, PLAN, 'utf8');
  writeFileSync(bigPath, BIG_PLAN, 'utf8');
  // A project of its own for headings: two cards, then a handwritten heading with an HTML
  // comment below it (lines that the board does not show).
  const headingDir = resolve(dir, 'Heading');
  const headingPath = resolve(headingDir, 'PLAN.md');
  mkdirSync(headingDir, { recursive: true });
  writeFileSync(headingPath, [
    '# Heading – Plan', '',
    '## Backlog', '',
    '### Card one', '- **Id:** k-one', '- **Type:** task', '',
    '### Card two', '- **Id:** k-two', '- **Type:** task', '',
    '### Card three', '- **Id:** k-three', '- **Type:** task', '',
    // The comment comes before the Id line.
    '### Notes', '', '<!--', '  rule that is only in the file', '-->', '- **Id:** h:notes', '',
    '### Card four', '- **Id:** k-four', '- **Type:** task', '',
    '## Doing', '', '## Review', '', '## Done', '', '## Waiting', '',
  ].join('\n') + '\n', 'utf8');
  writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'MCP', path: planPath }, { name: 'Big', path: bigPath }, { name: 'Heading', path: headingPath }] }), 'utf8');

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  server = spawn('node', [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      WAHSS_CONFIG: configPath,
      WAHSS_STATE_DIR: stateDir,
      XPC_SERVICE_NAME: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  server.stdout.on('data', d => { bootLog += d; });
  server.stderr.on('data', d => { bootLog += d; });
  const up = await waitFor(async () => (await fetch(`${url}/api/projects`)).ok);
  truthy(up, 'server: started on the temporary config');
  if (!up) { console.log(bootLog); throw new Error('the server did not start'); }

  const plan = () => readFileSync(planPath, 'utf8');
  const history = () => existsSync(historyPath)
    ? readFileSync(historyPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    : [];
  const linesFor = id => history().filter(h => h.cardId === id);

  // The whole chain as Chat: create, edit (prependBody), move, archive.
  {
    const m = await startMcp({ url, clientName: 'claude-ai' });
    const created = await m.call('wahssboard_create_card', { project: 'mcp', title: 'MCP-the-chain', body: 'The first line', type: 'task' });
    eq([sc(created).outcome, created.isError], ['written', false], 'chain: create writes (the project name in any case)');
    const id = sc(created).card?.id;
    truthy(id && plan().includes(`- **Id:** ${id}`), 'chain: the card is in PLAN.md with its id');
    eq(sc(created).project, 'MCP', 'chain: the response has the project\'s canonical name');

    const changed = await m.call('wahssboard_edit_card', { project: 'MCP', id, prependBody: 'Newest first' });
    eq(sc(changed).outcome, 'written', 'chain: edit with prependBody writes');
    const shown = await m.call('wahssboard_show_card', { project: 'MCP', id });
    truthy(/Newest first[\s\S]*The first line/.test(sc(shown).body || ''), 'chain: show_card shows the body with the newest on top');
    eq(sc(shown).type, 'task', 'chain: show_card shows the type');

    const moved = await m.call('wahssboard_move_card', { project: 'MCP', id, column: 'doing' });
    truthy(/^Moved ".*" to doing\./.test(text(moved)), `move: the response says where (${text(moved).split('\n')[0]})`);
    eq([sc(moved).outcome, sc(moved).card?.column], ['written', 'doing'], 'chain: move to doing');
    const lines = linesFor(id);
    eq(lines.map(r => r.action), ['create', 'edit', 'move'], 'chain: the card history has create, edit, move');
    eq([...new Set(lines.map(r => r.writer))], ['chat'], 'chain: the lines have the writer chat (claude-ai)');

    // Archiving removes the card's lines and leaves the terminal line.
    const archived = await m.call('wahssboard_archive_card', { project: 'MCP', id });
    eq(sc(archived).outcome, 'written', 'chain: archive writes');
    truthy(!plan().includes(id), 'chain: the card is gone from PLAN.md');
    truthy(readFileSync(archivePath, 'utf8').includes('MCP-the-chain'), 'chain: the card is in PLAN-ARCHIVE.md');
    eq(linesFor(id).map(r => [r.action, r.writer]), [['archive', 'chat']], 'chain: the archiving is logged with the writer chat');

    // Search across every project: a word that is only in the other project's bodies, and the
    // archived card only with archive: true.
    const inBodyHits = await m.call('wahssboard_search_cards', { query: 'long BODY' });
    eq([inBodyHits.isError, sc(inBodyHits).total, sc(inBodyHits).truncated, (sc(inBodyHits).hits || []).length], [false, 150, true, 50],
      'search: a word that is only in the bodies of Big, 150 hits cut to 50');
    truthy((sc(inBodyHits).hits || []).every(h => h.project === 'Big' && h.in === 'body' && h.snippet), 'search: the body hits have a project and an excerpt');
    const iMcp = await m.call('wahssboard_search_cards', { query: 'stay' });
    eq((sc(iMcp).hits || []).map(h => [h.project, h.column, h.id]), [['MCP', 'backlog', '2026-11-01:existing-card']], 'search: a body hit in the first project, with id');
    const withoutArchive = await m.call('wahssboard_search_cards', { query: 'MCP-the-chain' });
    eq([withoutArchive.isError, sc(withoutArchive).total], [false, 0], 'search: the archived card is not shown without archive');
    const withArchive = await m.call('wahssboard_search_cards', { query: 'MCP-the-chain', archive: true });
    eq((sc(withArchive).hits || []).map(h => [h.project, h.column, h.id, h.in]), [['MCP', 'archive', id, 'title']], 'search: archive: true finds the archived card with its id');
    eq(sc(withArchive).skipped, undefined, 'search: Big without an archive is not an error');
    // Two archives. The answer has the server's reason: to try again does not help.
    {
      const second = resolve(projDir, 'ARCHIVE.md');
      writeFileSync(second, '# MCP – Archive\n\n## 2020-01\n\n### Old\n');
      const before = [plan(), readFileSync(archivePath, 'utf8')];
      const why = /there are two archives in .* Make sure that every card in ARCHIVE\.md is in PLAN-ARCHIVE\.md too/;
      const said = [await m.call('wahssboard_archive_card', { project: 'MCP', id: '2026-11-01:existing-card' })];
      const filled = PLAN.replace('## Done\n', `## Done\n\n${Array.from({ length: 11 }, (_, i) => `### Full ${i}\n- **Id:** full:${i}\n- **Type:** task\n`).join('\n')}`);
      writeFileSync(planPath, filled);
      said.push(await m.call('wahssboard_create_card', { project: 'MCP', title: 'One too many', column: 'done' }));
      said.push(await m.call('wahssboard_move_card', { project: 'MCP', id: '2026-11-01:existing-card', column: 'done' }));
      for (const r of said) eq([sc(r).outcome, sc(r).reason, why.test(text(r)), /try again|changed at the same time/.test(text(r))], ['not-written', 'rejected', true, false], `two archives: the tool gives the server's reason (${text(r).split('\n')[0]})`);
      eq([plan() === filled, readFileSync(archivePath, 'utf8') === before[1]], [true, true], 'two archives: nothing is written');
      const search = await m.call('wahssboard_search_cards', { query: 'stay', archive: true });
      eq([(sc(search).skipped || []).map(x => why.test(x.reason)), why.test(text(search))], [[true], true], `two archives: the search says why the archive is left out (${text(search).slice(0, 300)})`);
      rmSync(second);
      writeFileSync(planPath, before[0]);
    }
    const empty = await m.call('wahssboard_search_cards', { query: '   ' });
    eq([empty.isError, sc(empty).reason], [true, 'rejected'], 'search: an empty query is rejected');

    // Value and Assigned in both languages. The schema rejects before the server is asked, so
    // it must take the Swedish words itself; the server stores the English ones. The file had
    // Swedish field lines from the start, and the archive entry comes from the card's raw
    // text, so it becomes English too.
    {
      for (const [language, value, newValue, newAssigned] of [
        ['swedish', 'hög', 'låg', 'människa'],
        ['english', 'high', 'low', 'human'],
      ]) {
        const k = await m.call('wahssboard_create_card', { project: 'MCP', title: `Language card ${language}`, body: 'Body', value, assigned: 'code' });
        eq([k.isError, sc(k).outcome], [false, 'written'], `language: create with ${language} value writes`);
        const kid = sc(k).card?.id;
        const v1 = sc(await m.call('wahssboard_show_card', { project: 'MCP', id: kid }));
        eq([v1.value, v1.assigned], ['high', 'code'], `language: show_card after create with ${language} value shows the English word`);
        const e = await m.call('wahssboard_edit_card', { project: 'MCP', id: kid, value: newValue, assigned: newAssigned });
        eq([e.isError, sc(e).outcome], [false, 'written'], `language: edit with ${language} value and assigned writes`);
        const v2 = sc(await m.call('wahssboard_show_card', { project: 'MCP', id: kid }));
        eq([v2.value, v2.assigned], ['low', 'human'], `language: show_card after edit with ${language} values shows the English words`);
        const lines = plan().split('\n');
        const start = lines.indexOf(`### Language card ${language}`);
        eq(lines.slice(start + 2, start + 4), ['- **Value:** low', '- **Assigned:** human'], `language: the lines on disk are English after ${language} input`);
        const archived = await m.call('wahssboard_archive_card', { project: 'MCP', id: kid });
        eq(sc(archived).outcome, 'written', `language: the card is archived (${language})`);
      }
      truthy(!/^- \*\*(Värde|Storlek|Typ|Tilldelad|Tillagd|Planerad|Startad|Klar):/m.test(plan()), 'language: PLAN.md has no Swedish field lines left after a write');
      truthy(/^- \*\*Added:\*\* 2026-11-01$/m.test(plan()), 'language: CONTROL the existing card\'s Tillagd is now Added');
      const archive = readFileSync(archivePath, 'utf8');
      truthy(archive.includes('### Language card swedish') && (archive.match(/^- \*\*Value:\*\* low$/gm) || []).length === 2 && !/^- \*\*(Värde|Tilldelad|Tillagd|Klar):/m.test(archive),
        'language: the archive entries have English field lines');
      const unknown = await m.call('wahssboard_create_card', { project: 'MCP', title: 'Language card unknown', value: 'important' });
      eq([unknown.isError, plan().includes('Language card unknown')], [true, false], 'language: an unknown value is rejected and nothing is written');
    }

    // An http(s) link in the body becomes plain text instead of a 400. A javascript: link is
    // still rejected.
    const link = await m.call('wahssboard_create_card', { project: 'MCP', title: 'The link card', body: 'Source: <a href="https://example.com/a?b=1&amp;c=2">The article</a>' });
    eq([link.isError, sc(link).outcome], [false, 'written'], 'link: create with <a href> writes');
    truthy(plan().includes('Source: The article (https://example.com/a?b=1&amp;c=2)'), 'link: the address is text in PLAN.md');
    const linkId = sc(link).card?.id;
    const link2 = await m.call('wahssboard_edit_card', { project: 'MCP', id: linkId, prependBody: '<a href="https://x.example/b">https://x.example/b</a>' });
    eq([link2.isError, sc(link2).outcome], [false, 'written'], 'link: edit with prependBody and <a href> writes');
    truthy(plan().includes('https://x.example/b<br><br>Source: The article'), 'link: the prepended link is an address at the top');
    const dangerous = await m.call('wahssboard_edit_card', { project: 'MCP', id: linkId, body: '<a href="javascript:alert(1)">x</a>' });
    eq([dangerous.isError, sc(dangerous).reason], [true, 'rejected'], 'link: a javascript: link is still rejected');
    truthy(plan().includes('https://x.example/b<br><br>Source: The article'), 'link: the rejected write changed nothing');

    const list = await m.call('wahssboard_list_cards', { project: 'MCP' });
    eq(list.isError, false, 'list_cards: succeeds');
    const card = (sc(list).columns || []).flatMap(c => c.cards);
    truthy(card.some(k => k.id === 'h:section' && k.isHeader === true), 'list_cards: the heading is marked isHeader');
    truthy(!/--- Section/.test(text(list)) && card.every(k => !('body' in k) && !('description' in k)),
      'list_cards: no body, and no "--- " before the heading');
    truthy(card.every(k => !Object.values(k).some(v => v === null || v === '' || v === false)), 'list_cards: empty fields are left out');
    eq(typeof sc(list).recentTerminalEvents, 'number', 'list_cards: recentTerminalEvents is a number');
    m.close();
  }

  // Headings, in a project of their own so that the sections do not depend on what earlier
  // tests left.
  {
    const m = await startMcp({ url, clientName: 'claude-ai' });
    const heading = () => readFileSync(headingPath, 'utf8');
    const created = await m.call('wahssboard_create_header', { project: 'Heading', title: 'New section', column: 'backlog', index: 2 });
    eq([created.isError, sc(created).outcome, sc(created).card?.column], [false, 'written', 'backlog'], 'heading: create_header writes');
    const hid = sc(created).card?.id;
    truthy(hid && heading().includes(`### New section\n- **Id:** ${hid}\n`), 'heading: on disk with an Id line');
    eq(heading().indexOf('### New section') > heading().indexOf('### Card one') && heading().indexOf('### New section') < heading().indexOf('### Card two'), true,
      'heading: index 2 = the second place in the column');
    const list = await m.call('wahssboard_list_cards', { project: 'Heading', column: 'backlog' });
    truthy((sc(list).columns?.[0]?.cards || []).some(k => k.id === hid && k.isHeader === true), 'heading: listed as a heading');

    const wrongTitle = await m.call('wahssboard_create_header', { project: 'Heading', title: '--- Section', column: 'backlog' });
    eq([wrongTitle.isError, sc(wrongTitle).reason], [true, 'rejected'], 'heading: the check of the title\'s prefix applies here too (the same core as POST /api/headers)');

    const renamed = await m.call('wahssboard_edit_card', { project: 'Heading', id: hid, title: 'Renamed section' });
    eq(sc(renamed).outcome, 'written', 'heading: edit_card renames the heading');
    truthy(heading().includes(`### Renamed section\n- **Id:** ${hid}`), 'heading: the new title on disk, the same id');

    // Without withCards only the heading moves; with it the cards come along.
    const alone = await m.call('wahssboard_move_card', { project: 'Heading', id: hid, column: 'waiting' });
    eq(sc(alone).outcome, 'written', 'heading: move_card without withCards writes');
    truthy(/## Backlog[\s\S]*### Card two[\s\S]*## Waiting[\s\S]*### Renamed section/.test(heading()), 'heading: without withCards the cards stayed in backlog');
    await m.call('wahssboard_move_card', { project: 'Heading', id: hid, column: 'backlog', index: 2 });
    const whole = await m.call('wahssboard_move_card', { project: 'Heading', id: hid, column: 'waiting', withCards: true });
    eq(sc(whole).outcome, 'written', 'heading: move_card with withCards writes');
    truthy(/## Waiting[\s\S]*### Renamed section[\s\S]*### Card two[\s\S]*### Card three/.test(heading()), 'heading: with withCards the cards came along');

    // delete_header only takes headings.
    const cardId = (sc(await m.call('wahssboard_list_cards', { project: 'Heading', column: 'backlog' })).columns?.[0]?.cards || [])[0]?.id;
    const onCard = await m.call('wahssboard_delete_header', { project: 'Heading', id: cardId });
    eq([onCard.isError, sc(onCard).outcome, sc(onCard).reason], [true, 'not-written', 'rejected'], 'heading: delete_header refuses a card');
    truthy(heading().includes('### Card one'), 'heading: the card is still there');

    const gone = await m.call('wahssboard_delete_header', { project: 'Heading', id: hid });
    eq(sc(gone).outcome, 'written', 'heading: delete_header removes the heading');
    truthy(!heading().includes(hid) && heading().includes('### Card two') && heading().includes('### Card three'), 'heading: the cards below it stayed');
    eq((sc(gone).notices || []).filter(n => /under the heading/.test(n)).length, 0, 'heading: no notice when the heading had no hidden lines');

    // The handwritten heading with an HTML comment: removed, and the response says so.
    const note = await m.call('wahssboard_delete_header', { project: 'Heading', id: 'h:notes' });
    eq(sc(note).outcome, 'written', 'heading: delete_header removes a heading with hidden lines');
    truthy((sc(note).notices || []).some(n => /3 lines in PLAN\.md that the board does not show/.test(n)), 'heading: the response says how many hidden lines were removed');
    truthy(!heading().includes('rule that is only in the file'), 'heading: the hidden lines are gone, as with wahss delete');
    truthy(heading().includes('### Card four'), 'heading: the card below the handwritten heading stayed');
    m.close();
  }

  // The writer per host: only claude-code writes as code, everything else as chat.
  {
    const cases = [['claude-code', 'code'], ['local-agent-mode-wahss', 'chat'], ['an-unknown-café-host', 'chat']];
    for (const [name, writer] of cases) {
      const m = await startMcp({ url, clientName: name });
      const r = await m.call('wahssboard_create_card', { project: 'MCP', title: `Writer ${name}` });
      const id = sc(r).card?.id;
      eq(linesFor(id).map(x => x.writer), [writer], `writer: ${name} is written as ${writer} in the card history`);
      if (name === 'an-unknown-café-host') truthy(/an-unknown-café-host/.test(m.stderr()), 'writer: the unknown host\'s name is on stderr');
      m.close();
    }
  }

  // A rejection leaves the file untouched.
  {
    const m = await startMcp({ url, clientName: 'claude-ai' });
    const before = plan();
    const table = await m.call('wahssboard_create_card', { project: 'MCP', title: 'With table', body: 'x <table><tr><td>1</td></tr></table>' });
    eq([sc(table).outcome, sc(table).reason, table.isError], ['not-written', 'rejected', true], 'rejection: <table> in body gives rejected');
    truthy(/table/.test(sc(table).error || ''), 'rejection: the server\'s message comes along word for word');
    eq(plan(), before, 'rejection: <table> leaves PLAN.md untouched');

    const unknown = await m.call('wahssboard_list_cards', { project: 'No such' });
    eq([sc(unknown).reason, unknown.isError], ['rejected', true], 'rejection: an unknown project gives rejected');
    truthy(/MCP/.test(sc(unknown).error || '') && /Big/.test(sc(unknown).error || ''), 'rejection: an unknown project lists the known ones');

    const heading = await m.call('wahssboard_edit_card', { project: 'MCP', id: 'h:section', prependBody: 'text on a heading' });
    eq([sc(heading).reason, heading.isError], ['rejected', true], 'rejection: a body on a heading gives rejected');
    eq(plan(), before, 'rejection: the heading case leaves PLAN.md untouched');

    // Finding a card to write to: a prefix gives no match, the exact slug of the title does.
    const s = await m.call('wahssboard_create_card', { project: 'MCP', title: 'Slug test the card' });
    const id = sc(s).card?.id;
    const middle = plan();
    const prefix = await m.call('wahssboard_edit_card', { project: 'MCP', id: id.slice(0, 8), prependBody: 'wrong card?' });
    eq([sc(prefix).outcome, sc(prefix).reason], ['not-written', 'not-found'], 'lookup: the start of an id is not enough to write');
    const slugPrefix = await m.call('wahssboard_edit_card', { project: 'MCP', id: 'slug-test', prependBody: 'wrong card?' });
    eq(sc(slugPrefix).reason, 'not-found', 'lookup: the start of a slug is not enough to write');
    eq(plan(), middle, 'lookup: the prefixes leave PLAN.md untouched');
    const viaSlug = await m.call('wahssboard_edit_card', { project: 'MCP', id: 'slug-test-the-card', prependBody: 'right card' });
    eq([sc(viaSlug).outcome, sc(viaSlug).card?.id], ['written', id], 'lookup: the exact slug of the title finds the card');
    truthy((sc(viaSlug).notices || []).some(n => /from its title/.test(n)), 'lookup: the response says that the slug matched');
    // A title longer than 40 characters: the whole of it, and no beginning.
    const long = await m.call('wahssboard_create_card', { project: 'MCP', title: 'Slug test with a title that goes on for a good while longer' });
    const beforeLong = plan();
    const cutTitle = await m.call('wahssboard_edit_card', { project: 'MCP', id: 'slug-test-with-a-title-that-goes-on-for-a-good', prependBody: 'wrong card?' });
    eq([sc(cutTitle).reason, plan() === beforeLong], ['not-found', true], 'lookup: a long title cut somewhere is not enough to write');
    truthy(/whole id, or its whole title in lower case with hyphens/.test(sc(cutTitle).error || ''), `lookup: the error says what to use (${sc(cutTitle).error})`);
    const wholeTitle = await m.call('wahssboard_edit_card', { project: 'MCP', id: 'slug-test-with-a-title-that-goes-on-for-a-good-while-longer', prependBody: 'right card' });
    eq([sc(wholeTitle).outcome, sc(wholeTitle).card?.id], ['written', sc(long).card?.id], 'lookup: the whole of a long title finds the card');
    // One title is exactly 40 characters and the next begins in the same way. When the first is
    // renamed or archived, the same text must not reach the next.
    {
      const text = 'slug-forty-exactly-forty-characters-long';
      const first = sc(await m.call('wahssboard_create_card', { project: 'MCP', title: 'Slug forty exactly forty characters long' })).card?.id;
      const next = sc(await m.call('wahssboard_create_card', { project: 'MCP', title: 'Slug forty exactly forty characters long and more' })).card?.id;
      eq(text.length, 40, 'lookup twice: CONTROL the title is 40 characters');
      const edit = async () => sc(await m.call('wahssboard_edit_card', { project: 'MCP', id: text, prependBody: 'for the first' }));
      const hit = await edit();
      eq([hit.outcome, hit.card?.id], ['written', first], 'lookup twice: the text finds the first card');
      for (const [tool, args] of [['wahssboard_edit_card', { title: 'Slug renamed' }], ['wahssboard_archive_card', {}]] as [string, Record<string, unknown>][]) {
        eq(sc(await m.call(tool, { project: 'MCP', id: first, ...args })).outcome, 'written', `lookup twice: CONTROL ${tool} on the first card`);
        const beforeRetry = plan();
        const again = await edit();
        eq([again.outcome, again.reason, plan() === beforeRetry], ['not-written', 'not-found', true], `lookup twice: after ${tool} the same text writes nothing`);
        truthy(again.error?.includes(`${next} ("Slug forty exactly forty characters long and more")`), `lookup twice: the error lists the next card with id and title (${again.error})`);
      }
    }
    const read = await m.call('wahssboard_show_card', { project: 'MCP', id: id.slice(0, 8) });
    eq(sc(read).id, id, 'lookup: a read accepts an unambiguous prefix');

    // A locked card: locked, and the file untouched.
    const lock = await (await fetch(`${url}/api/lock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'MCP', cardId: id, locker: 'ui-mcp-test' }),
    })).json();
    truthy(lock.lock?.lockId, 'lock: CONTROL the lock was taken');
    const mtimeBefore = statSync(planPath).mtimeMs;
    const locked = await m.call('wahssboard_edit_card', { project: 'MCP', id, prependBody: 'must not land' });
    eq([sc(locked).outcome, sc(locked).reason, locked.isError], ['not-written', 'locked', false], 'lock: a locked card gives locked, not an error');
    eq(sc(locked).lockedBy, 'ui-mcp-test', 'lock: the holder in the response');
    eq(statSync(planPath).mtimeMs, mtimeBefore, 'lock: PLAN.md has an unchanged mtime');
    await fetch(`${url}/api/lock/${lock.lock.lockId}`, { method: 'DELETE' });

    m.close();
  }

  // ── The write queue on a real server ──
  // The MCP server sends X-Wahss-Defer, so a write during a pause is queued (202) and not
  // rejected. Queued: the file is untouched. Resume: written, with the host's writer. A pause
  // that runs out: `failed/pause-expired`, shown in the next response.
  {
    const m = await startMcp({ url, clientName: 'claude-ai' });
    const pauseFor = async ttlSeconds => (await fetch(`${url}/api/pause/MCP`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ttlSeconds }),
    })).json();
    const queueEntries = async () => (await (await fetch(`${url}/api/queue/MCP`)).json()).entries || [];

    // A card with a body long enough for the notice that it shrinks.
    const long = 'Long text to shrink. '.repeat(20);
    const shrinkCard = await m.call('wahssboard_create_card', { project: 'MCP', title: 'The shrink card', body: long });
    const shrinkId = sc(shrinkCard).card?.id;
    truthy(shrinkId, 'queue: CONTROL the card to shrink was created before the pause');

    const pause = await pauseFor(120);
    truthy(pause.paused, 'queue: CONTROL the project was paused');
    const beforePause = plan();
    const mtimeBeforePause = statSync(planPath).mtimeMs;

    const queued = await m.call('wahssboard_create_card', { project: 'MCP', title: 'Queued during the pause' });
    eq([sc(queued).outcome, queued.isError], ['queued', false], 'queue: create during a pause gives queued with isError false');
    const queueId = sc(queued).queueId;
    truthy(/^[0-9a-f]{24}$/.test(queueId || ''), 'queue: the response has the server\'s queueId');
    eq(sc(queued).expiresAt, new Date(pause.expiresAt).toISOString(), 'queue: expiresAt is the pause\'s');
    eq(sc(queued).queue, { queued: 1 }, 'queue: the response has the queue\'s summary with the new entry');
    eq([plan(), statSync(planPath).mtimeMs], [beforePause, mtimeBeforePause], 'queue: PLAN.md untouched and its mtime unchanged after a 202');

    // The notice from the dry run reaches the 202 and the response.
    const shrink = await m.call('wahssboard_edit_card', { project: 'MCP', id: shrinkId, body: 'card' });
    eq(sc(shrink).outcome, 'queued', 'queue: replacing the body is queued');
    truthy((sc(shrink).notices || []).some(n => /characters shorter/.test(n)), 'queue: the notice that the body shrinks comes with the queued response');
    const raw = await fetch(`${url}/api/apply/MCP`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wahss-Defer': '1', 'X-Wahss-Client': 'chat' },
      body: JSON.stringify({ ops: [{ op: 'edit', id: shrinkId, body: 'even shorter' }] }),
    });
    const rawBody = await raw.json();
    eq(raw.status, 202, 'queue: CONTROL a raw deferred apply gives 202');
    truthy((rawBody.notices || []).some(n => /characters shorter/.test(n)), 'queue: the 202 has the notices from the dry run');
    eq(plan(), beforePause, 'queue: PLAN.md untouched after three queued writes');

    // A card that is not found during the pause.
    const missing = await m.call('wahssboard_edit_card', { project: 'MCP', id: 'card-not-there', prependBody: 'x' });
    truthy(sc(missing).reason === 'not-found' && /do not create the card again/.test(sc(missing).error || ''),
      'queue: not-found during a pause mentions the pause');

    // The pause in the reads.
    const list = await m.call('wahssboard_list_cards', { project: 'MCP' });
    eq([sc(list).paused, sc(list).expiresAt], [true, new Date(pause.expiresAt).toISOString()], 'queue: list_cards during a pause carries paused and expiresAt');
    eq(sc(list).queue, { queued: 3 }, 'queue: list_cards carries the queue\'s summary from the board response');
    const show = await m.call('wahssboard_show_card', { project: 'MCP', id: shrinkId });
    eq(sc(show).paused, true, 'queue: show_card during a pause carries paused');
    truthy(/wait with body/.test(text(show)), 'queue: show_card during a pause says that body should wait');

    const poster = await queueEntries();
    eq(poster.filter(e => e.status === 'queued').map(e => e.queueId).includes(queueId), true, 'queue: GET /api/queue shows the entry as queued');

    // A heading is queued like a card.
    const queuedHeading = await m.call('wahssboard_create_header', { project: 'MCP', title: 'Queued heading', column: 'backlog' });
    eq([sc(queuedHeading).outcome, queuedHeading.isError], ['queued', false], 'queue: create_header during a pause gives queued');
    truthy(/The heading gets its id/.test(text(queuedHeading)), 'queue: the sentence is about the heading, not a card');
    eq(plan(), beforePause, 'queue: the heading was not written during the pause');

    // Resume: the entries are written, in order, with the host's writer.
    await fetch(`${url}/api/pause/MCP`, { method: 'DELETE' });
    const written = await waitFor(async () => (await queueEntries()).find(e => e.queueId === queueId && e.status === 'written'));
    truthy(written, 'queue: the entry is written after resume');
    const newId = written?.results?.[0]?.id;
    eq(plan().split('\n').filter(l => l === '### Queued during the pause').length, 1, 'queue: the queued card is in PLAN.md exactly once');
    eq(linesFor(newId).map(r => [r.action, r.writer]), [['create', 'chat']], 'queue: the queued write is logged with the host\'s writer (chat)');
    const headingPost = await waitFor(async () => (await queueEntries()).find(e => e.queueId === sc(queuedHeading).queueId && e.status === 'written'));
    const queuedHeadingId = headingPost?.results?.[0]?.id;
    truthy(queuedHeadingId && plan().includes(`### Queued heading\n- **Id:** ${queuedHeadingId}\n`), 'queue: the queued heading is on disk with its Id line after resume');
    const afterResume = await m.call('wahssboard_show_card', { project: 'MCP', id: shrinkId });
    eq(sc(afterResume).body, 'even shorter', 'queue: the queued edits landed in the order they came');
    truthy(!('paused' in sc(afterResume)) && !('queue' in sc(afterResume)), 'queue: after resume neither paused nor queue in the response');

    // A pause that runs out: shown in the next response, nothing written. Short enough to wait
    // for, and long enough that the POST arrives in time also under load.
    const expiring = await pauseFor(5);
    truthy(expiring.paused, 'queue: CONTROL the project was paused for a short time');
    const beforeExpiry = plan();
    const expires = await m.call('wahssboard_create_card', { project: 'MCP', title: 'The pause ran out' });
    eq(sc(expires).outcome, 'queued', 'queue: create during the short pause is queued');
    const expired = await waitFor(async () => (await queueEntries()).find(e => e.queueId === sc(expires).queueId && e.status !== 'queued'));
    eq([expired?.status, expired?.error?.reason], ['failed', 'pause-expired'], 'queue: the entry becomes failed/pause-expired when the pause runs out');
    const next = await m.call('wahssboard_list_cards', { project: 'MCP' });
    const error = (sc(next).queue?.failed || []).find(f => f.queueId === sc(expires).queueId);
    eq([error?.reason, error?.ops], ['pause-expired', [{ op: 'add', title: 'The pause ran out' }]], 'queue: the next response has failed/pause-expired with op and title');
    truthy(/FAILED queued change [0-9a-f]{8} \(add "The pause ran out"; by chat, queued \d\d:\d\d\) \[pause-expired\]/.test(text(next)),
      'queue: the next response\'s text says what failed, by whom and when');
    truthy(!/Gör om den\.|Send it again\./.test(text(next) + JSON.stringify(sc(next))) && /first check with/.test(text(next)),
      'queue: the server\'s unconditional "send it again" does not reach the response, only "first check"');
    eq(plan(), beforeExpiry, 'queue: the expired entry was never written');
    // The retry: the response to a successful write still has the entry, but never as a call
    // to do it again, or every call would give a duplicate.
    const retry = await m.call('wahssboard_create_card', { project: 'MCP', title: 'The pause ran out' });
    eq(sc(retry).outcome, 'written', 'queue: the retry is written');
    truthy((sc(retry).queue?.failed || []).some(f => f.queueId === sc(expires).queueId)
      && !/Gör om den\.|Send it again\./.test(text(retry) + JSON.stringify(sc(retry))) && /first check with/.test(text(retry)),
      'queue: the response to the retry has the failed entry without an unconditional call to repeat it');
    eq(plan().split('\n').filter(l => l === '### The pause ran out').length, 1, 'queue: after the retry the card is there exactly once');
    m.close();
  }

  // The size of the list_cards response: 150 cards below the limit in both forms, and no card
  // lost.
  {
    const m = await startMcp({ url, clientName: 'claude-code' });
    const r = await m.call('wahssboard_list_cards', { project: 'Big' });
    const card = (sc(r).columns || []).flatMap(c => c.cards);
    eq(card.length, 150, 'size: all 150 cards are there');
    const textBytes = Buffer.byteLength(text(r));
    const scBytes = Buffer.byteLength(JSON.stringify(sc(r)));
    console.log(`size: 150 cards → text ${textBytes} B, structuredContent ${scBytes} B (limit ${LIST_CARDS_MAX_BYTES} B)`);
    truthy(textBytes <= LIST_CARDS_MAX_BYTES, `size: the text ${textBytes} B ≤ ${LIST_CARDS_MAX_BYTES} B`);
    truthy(scBytes <= LIST_CARDS_MAX_BYTES, `size: structuredContent ${scBytes} B ≤ ${LIST_CARDS_MAX_BYTES} B`);
    truthy(!/Long body/.test(text(r) + JSON.stringify(sc(r))), 'size: no body in the response');
    eq(text(r).split('\n').filter(l => / \| Card \d+:/.test(l)).length, 150, 'size: the text has one line per card');
    const oneColumn = await m.call('wahssboard_list_cards', { project: 'Big', column: 'Doing' });
    eq((sc(oneColumn).columns || []).map(c => c.id), ['doing'], 'list_cards: the column filter ignores case');
    m.close();
  }

  // A card whose text is Markdown: show_card gives the raw text and says so, body is rejected,
  // prependBody puts a paragraph before it. The card is written by hand last in the file, as a
  // stranger would, and this block is the last one that shares the server.
  {
    const heading = () => readFileSync(headingPath, 'utf8');
    const MD = ['First paragraph.', '', '- [ ] a', '- [x] b', 'After'];
    writeFileSync(headingPath, `${heading().replace(/\n+$/, '')}\n\n### Markdown via MCP\n${MD.join('\n')}\n- **Id:** md-mcp\n`, 'utf8');
    const m = await startMcp({ url, clientName: 'claude-ai' });
    const shown = await m.call('wahssboard_show_card', { project: 'Heading', id: 'md-mcp' });
    eq([sc(shown).body, sc(shown).bodyFormat], [MD.join('\n'), 'markdown'], 'markdown: show_card gives the raw text and says that it is Markdown');
    const plain = await m.call('wahssboard_show_card', { project: 'Heading', id: 'k-one' });
    eq(sc(plain).bodyFormat, undefined, 'markdown: CONTROL an ordinary card has no bodyFormat');
    const before = heading();
    const wholeBody = await m.call('wahssboard_edit_card', { project: 'Heading', id: 'md-mcp', body: 'replaces everything' });
    eq([sc(wholeBody).outcome === 'written', heading() === before], [false, true], 'markdown: body is rejected and nothing is written');
    truthy(/before or after/.test(text(wholeBody) + JSON.stringify(sc(wholeBody))), 'markdown: the response says what to do instead');
    const addition = await m.call('wahssboard_edit_card', { project: 'Heading', id: 'md-mcp', prependBody: 'Newest first.' });
    eq(sc(addition).outcome, 'written', 'markdown: prependBody writes');
    truthy(heading().includes(`### Markdown via MCP\nNewest first.\n\n${MD.join('\n')}\n- **Id:** md-mcp\n`), 'markdown: a paragraph before the text, and the text is still there line by line');
    // Without text after the bullets it is a card of one line with a checklist: body is the
    // line, the items stand on their own, and body can be replaced.
    const LIST = MD.slice(0, -1);
    writeFileSync(headingPath, `${heading().replace(/\n+$/, '')}\n\n### Checklist via MCP\n${LIST.join('\n')}\n- **Id:** list-mcp\n`, 'utf8');
    const list = sc(await m.call('wahssboard_show_card', { project: 'Heading', id: 'list-mcp' }));
    eq([list.body, list.bodyFormat, (list.checklist || []).map(i => [i.text, i.done])], ['First paragraph.', undefined, [['a', false], ['b', true]]], 'checklist: show_card gives the line and the items separately, not Markdown');
    const changed = await m.call('wahssboard_edit_card', { project: 'Heading', id: 'list-mcp', body: 'New text.' });
    eq([sc(changed).outcome, heading().includes(`### Checklist via MCP\n${['New text.', ...LIST.slice(1)].join('\n')}\n- **Id:** list-mcp\n`)], ['written', true], 'checklist: body replaces the line, and the items are still there line by line');
    m.close();
  }

  // The protocol: every line on stdout from every MCP process was JSON-RPC 2.0.
  await sleep(200);
  eq(stdoutViolations, [], 'protocol: every line on stdout is JSON-RPC 2.0');
} finally {
  for (const p of children) { try { p.kill('SIGTERM'); } catch { /* already dead */ } }
  for (const s of stubs) await s.close();
  if (server) server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

console.log(`\nmcp-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
