// The CLI's exit codes and requests. A lock conflict (423) exits with its own code 4, apart
// from other errors (1), so a script can branch on the code instead of matching stderr.
//
// A small stub plays the server, and bin/wahss is run against it through WAHSS_URL. Plain node
// without a test framework, run by `npm test`.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { writeFileSync, readFileSync, rmSync, mkdtempSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { WRITE_FIELDS } from './write-fields.ts';
import { AGENT_ENV } from '../bin/lib/client-rules.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WAHSS_BIN = resolve(__dirname, '../bin/wahss');

// Without WAHSS_LOCK_FILE, bin/wahss reads the developer's ~/.wahss/active-lock.json and sends
// someone else's lock id on every call.
const CLI_ENV = (extra) => ({
  ...process.env,
  WAHSS_LOCK_FILE: join(tmpdir(), `wahss-cliexit-lock-${process.pid}.json`),
  ...extra,
});

let failed = 0;
let passed = 0;

function eq(got, expected, label) {
  if (got === expected) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${expected}\n  got:      ${got}`);
  }
}

function truthy(v, label) {
  if (v) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`);
  }
}

// Answers the three calls `wahss edit` makes: projects, board, PATCH.
function startStub({ patchStatus, patchBody, boardBody = { mtime: 1, columns: [] } }) {
  return new Promise<any>(resolveServer => {
    const server = createServer((req, res) => {
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.url === '/api/projects') {
        // `due` is needed: the stub plays a current server, and `wahss projects` rightly fails
        // on a response without it. Tests that play an old server use startCapStub.
        return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md', due: 0 }] });
      }
      if (req.url.startsWith('/api/board/')) {
        return send(200, boardBody);
      }
      if (req.method === 'PATCH' && req.url.startsWith('/api/cards/')) {
        // Empty the body before answering, or some clients hang.
        req.on('data', () => {});
        req.on('end', () => send(patchStatus, patchBody));
        return;
      }
      send(404, { error: 'not found' });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = (server.address() as AddressInfo);
      resolveServer({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function runWahss(url, args) {
  return new Promise<any>(resolveRun => {
    const child = spawn('node', [WAHSS_BIN, ...args], {
      env: CLI_ENV({ WAHSS_URL: url }),
    });
    child.on('close', code => resolveRun(code));
  });
}

async function caseExit({ patchStatus, patchBody, label, expectedExit }) {
  const { server, url } = await startStub({ patchStatus, patchBody });
  try {
    const code = await runWahss(url, ['edit', 'CARD-1', '--body', 'x', '--project', 'Foo']);
    eq(code, expectedExit, label);
  } finally {
    server.close();
  }
}

// 423 → exit 4
await caseExit({
  patchStatus: 423,
  patchBody: { error: 'the card is locked', lock: { locker: 'ui-x', reason: 'Panel öppen', expiresAt: Date.now() + 90000 } },
  label: 'cli: a 423 lock conflict exits with code 4',
  expectedExit: 4,
});

// 500 → exit 1
await caseExit({
  patchStatus: 500,
  patchBody: { error: 'internal server error' },
  label: 'cli: a 500 server error exits with code 1',
  expectedExit: 1,
});

// 404 (unknown card id) → exit 1
await caseExit({
  patchStatus: 404,
  patchBody: { error: 'okänt card-id' },
  label: 'cli: a 404 for an unknown card exits with code 1',
  expectedExit: 1,
});

// A positional title that differs from --title is rejected instead of one being ignored. It
// fails before any request, so no stub is needed.
{
  const code = await runWahss('http://127.0.0.1:1', ['add', 'Foo', '--title', 'Bar', '--project', 'Foo']);
  eq(code, 1, 'cli: add with an ambiguous title (positional ≠ --title) exits with code 1');
}

// A server that cannot be reached exits with 1: only 0, 1 and 4 are documented. WAHSS_URL
// points to a port nobody listens on.
{
  const code = await runWahss('http://127.0.0.1:1', ['projects']);
  eq(code, 1, 'cli: a server that cannot be reached exits with code 1 (not 2)');
}

// An invalid --position (not a number, or below 1) fails instead of being dropped.
{
  const code = await runWahss('http://127.0.0.1:1', ['move', 'CARD-1', 'doing', '--position', 'abc']);
  eq(code, 1, 'cli: --position abc (not a number) exits with code 1');
}
{
  const code = await runWahss('http://127.0.0.1:1', ['move', 'CARD-1', 'doing', '--position', '0']);
  eq(code, 1, 'cli: --position 0 (below the 1-based minimum) exits with code 1');
}
// `--position` without a value becomes the boolean true, and Number(true) is 1: the top,
// although nobody asked for it. This has to run against a server that answers: on a dead port
// the CLI exits 1 anyway. So both the exit code and "no request was sent" are asserted.
{
  const { server, seen, url } = await startBodyStub({ postBody: { created: { id: 'x', column: 'backlog' } } });
  try {
    const r = await runWahssIO(url, ['add', 'X', '--column', 'backlog', '--position', '--typ', 'task', '--project', 'Foo']);
    eq(r.code, 1, 'cli: --position without a value (swallowed by --typ) exits with code 1');
    truthy(/--position needs a value/.test(r.err), 'cli: --position without a value gives an error about the position');
    eq(seen.length, 0, 'cli: --position without a value fails before the request (no card is created)');
  } finally { server.close(); }
}
// Counter-check: a valid --position goes through on the same stub.
{
  const { server, seen, url } = await startBodyStub({ postBody: { created: { id: 'x', column: 'backlog' } } });
  try {
    const r = await runWahssIO(url, ['add', 'X', '--column', 'backlog', '--position', '3', '--typ', 'task', '--project', 'Foo']);
    eq(r.code, 0, 'cli: a valid --position 3 exits 0');
    eq(seen[0]?.body?.position, 2, 'cli: --position 3 is sent as the 0-based index 2');
  } finally { server.close(); }
}
// The same for the other text flags: a forgotten value (`--typ --värde hög`) must never mean
// "clear", which would silently lose data.
{
  const { server, seen, url } = await startBodyStub({ patchBody: { card: { id: 'C', title: 'T' } } });
  try {
    const r = await runWahssIO(url, ['edit', 'C', '--typ', '--värde', 'hög', '--project', 'Foo']);
    eq(r.code, 1, 'cli: --typ without a value (swallowed by --värde) exits 1');
    eq(seen.length, 0, 'cli: ...and no request is sent (the field is not silently deleted)');
  } finally { server.close(); }
}

// A text flag without a value becomes the boolean true, and must not reach the server as
// title: true.
{
  const code = await runWahss('http://127.0.0.1:1', ['edit', 'CARD-1', '--title', '--size', 'M']);
  eq(code, 1, 'cli: --title without a value (swallowed by --size) exits with code 1');
}

// A boolean flag before the command must not swallow the command word.
{
  // With `--force delete` the exit code is 1 either way, so test with `--archive projects`,
  // which only exits 0 if `projects` is run.
  const { server, url } = await startStub({ patchStatus: 200, patchBody: {} });
  try {
    const code = await runWahss(url, ['--archive', 'projects']);
    eq(code, 0, 'cli: a boolean --archive before the command does not swallow the command word');
  } finally {
    server.close();
  }
}

// ── A closed pipe, and retries ──

// When the reader of stdout closes early, as `| head` does, wahss exits cleanly instead of
// crashing with a stack trace. The error the child sees depends on timing: EPIPE, ECONNRESET
// or ENOTCONN, since macOS uses socket pairs here. isBenignStdoutError covers all three.
{
  // A large board, so the JSON does not fit in the pipe's buffer and writing goes on after we
  // have closed.
  const bigCards = Array.from({ length: 400 }, (_, i) => ({
    id: `c${i}`, title: 'x'.repeat(200), description: 'y'.repeat(500), isHeader: false,
  }));
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }] });
    if (req.url.startsWith('/api/board/')) return send(200, { mtime: 1, columns: [{ id: 'backlog', name: 'Backlog', cards: bigCards }] });
    send(404, { error: 'not found' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = (server.address() as AddressInfo);
  const epipe = await new Promise<any>(resolveRun => {
    const child = spawn('node', [WAHSS_BIN, 'list', '--json', '--column', 'backlog', '--project', 'Foo'], {
      env: CLI_ENV({ WAHSS_URL: `http://127.0.0.1:${port}` }),
    });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    // Read the first chunk, then close.
    child.stdout.once('data', () => child.stdout.destroy());
    child.on('close', code => resolveRun({ code, stderr }));
  });
  server.close();
  eq(epipe.code, 0, 'cli: a pipe closed early exits cleanly with 0');
  eq(/Unhandled 'error'|throw er/.test(epipe.stderr), false, 'cli: a closed pipe gives no raw Node stack trace on stderr');
}

// A passing 5xx: 500 on the first attempts and 200 on the last. wahss retries.
{
  let patchAttempts = 0;
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }] });
    if (req.method === 'PATCH' && req.url.startsWith('/api/cards/')) {
      req.on('data', () => {});
      req.on('end', () => {
        patchAttempts++;
        if (patchAttempts < 3) return send(500, { error: 'transient hiccup' });
        send(200, { card: { id: 'CARD-1', title: 'Foo' }, mtime: 2 });
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = (server.address() as AddressInfo);
  const code = await runWahss(`http://127.0.0.1:${port}`, ['edit', 'CARD-1', '--value', 'hög', '--project', 'Foo']);
  server.close();
  eq(code, 0, 'cli: a passing 5xx is retried and succeeds (exit 0)');
  eq(patchAttempts, 3, 'cli: a passing 5xx took 3 attempts (PATCH is idempotent)');
}

// Adding a card is not idempotent and must not be retried on 5xx: the server may have created
// the card before it failed, and a retry would double it.
{
  let postAttempts = 0;
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }] });
    if (req.method === 'POST' && req.url.startsWith('/api/cards/')) {
      req.on('data', () => {});
      req.on('end', () => { postAttempts++; send(500, { error: 'transient hiccup' }); });
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = (server.address() as AddressInfo);
  const code = await runWahss(`http://127.0.0.1:${port}`, ['add', 'New card', '--type', 'bug', '--project', 'Foo']);
  server.close();
  eq(code, 1, 'cli: POST add with a 5xx exits 1 (no retry, or the card could double)');
  eq(postAttempts, 1, 'cli: POST add with a 5xx made only 1 attempt (not idempotent)');
}

// ── Clearing, placement, the archive report ──
// This stub keeps the request body: without it one cannot tell "sent as an empty string" from
// "not sent at all".
function startBodyStub({ patchBody = {}, postBody = {} } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    // writeFields is needed: the stub plays a current server, and one that does not announce
    // its fields is taken for older than the CLI.
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS });
    if (req.method === 'PATCH' || req.method === 'POST') {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { /* empty body */ }
        seen.push({ method: req.method, url: req.url, body: parsed });
        send(200, req.method === 'PATCH' ? patchBody : postBody);
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  return new Promise<any>(r => server.listen(0, '127.0.0.1', () => {
    r({ server, seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  }));
}

type CliResult = { code: number | null; out: string; err: string; };
function runWahssIO(url, args, extraEnv?, cwd?) {
  return new Promise<CliResult>(resolveRun => {
    const child = spawn('node', [WAHSS_BIN, ...args], { env: CLI_ENV({ WAHSS_URL: url, ...extraEnv }), ...(cwd ? { cwd } : {}) });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolveRun({ code, out, err }));
  });
}

// `--värde ""` clears the field. An empty string is falsy, so a test for a truthy value would
// drop the flag.
{
  const { server, seen, url } = await startBodyStub({ patchBody: { card: { id: 'CARD-1', title: 'T' } } });
  try {
    const r = await runWahssIO(url, ['edit', 'CARD-1', '--värde', '', '--project', 'Foo']);
    eq(r.code, 0, 'cli: --värde "" exits 0 (clears, does not fail on "nothing to update")');
    eq(JSON.stringify(seen.map(s => s.body)), JSON.stringify([{ value: '' }]),
      'cli: --värde "" sends value:"" to the server (the flag is not dropped)');
  } finally { server.close(); }
}
// Clearing works the same for every optional field.
{
  const { server, seen, url } = await startBodyStub({ patchBody: { card: { id: 'CARD-1', title: 'T' } } });
  try {
    await runWahssIO(url, ['edit', 'CARD-1', '--storlek', '', '--project', 'Foo']);
    await runWahssIO(url, ['edit', 'CARD-1', '--typ', '', '--project', 'Foo']);
    eq(JSON.stringify(seen.map(s => s.body)), JSON.stringify([{ size: '' }, { type: '' }]),
      'cli: --storlek "" and --typ "" are sent as empty strings');
  } finally { server.close(); }
}

// `--position first|last`: the default depends on the column, so the words make the intention
// explicit without counting cards.
{
  const { server, seen, url } = await startBodyStub({ patchBody: { card: { id: 'C', title: 'T' } } });
  try {
    await runWahssIO(url, ['move', 'C', 'backlog', '--position', 'first', '--project', 'Foo']);
    await runWahssIO(url, ['move', 'C', 'backlog', '--position', 'last', '--project', 'Foo']);
    const positions = seen.map(s => s.body.position);
    eq(positions[0], 0, 'cli: --position first → index 0');
    truthy(positions[1] >= 1_000_000, 'cli: --position last → an index past the column\'s length (the server clamps)');
  } finally { server.close(); }
}

// `--section` is passed on. If it collides with --position the error comes from the server,
// which owns the rule.
{
  const { server, seen, url } = await startBodyStub({ patchBody: { card: { id: 'C', title: 'T' } } });
  try {
    await runWahssIO(url, ['move', 'C', 'backlog', '--section', '💡 Ideas', '--project', 'Foo']);
    // Optional chaining: when the CLI fails before the request, this should be a failed
    // assertion and not a TypeError that stops the whole file.
    eq(seen[0]?.body?.section, '💡 Ideas', 'cli: --section is sent to the server word for word');
    const r = await runWahssIO(url, ['move', 'C', 'backlog', '--section', '--project', 'Foo']);
    eq(r.code, 1, 'cli: --section without a value (swallowed by the next flag) exits 1');
  } finally { server.close(); }
}

// `move` takes the column as an argument or as --column. Two different values fail without a
// write, with a specific message and not the usage text.
{
  const { server, seen, url } = await startBodyStub({ patchBody: { card: { id: 'C', title: 'T' } } });
  try {
    const flag = await runWahssIO(url, ['move', 'C', '--column', 'done', '--project', 'Foo']);
    eq(flag.code, 0, 'cli: move --column exits 0');
    eq(seen[0]?.body?.column, 'done', 'cli: move --column sends the column to the server');
    const alias = await runWahssIO(url, ['move', 'C', '--kolumn', 'review', '--project', 'Foo']);
    eq(alias.code, 0, 'cli: move --kolumn (alias) exits 0');
    eq(seen[1]?.body?.column, 'review', 'cli: move --kolumn sends the column to the server');
    const same = await runWahssIO(url, ['move', 'C', 'doing', '--column', 'doing', '--project', 'Foo']);
    eq(same.code, 0, 'cli: the same column as an argument and as --column is accepted');
    eq(seen[2]?.body?.column, 'doing', 'cli: the same column twice is sent once');
    // The same column spelled differently (an old name, capitals) is no conflict: normalised
    // ids are compared, as on the server.
    const aliasSame = await runWahssIO(url, ['move', 'C', 'pausat', '--column', 'waiting', '--project', 'Foo']);
    eq(aliasSame.code, 0, 'cli: the argument pausat and --column waiting are the same column (exit 0)');
    const otherCase = await runWahssIO(url, ['move', 'C', 'Done', '--column', 'done', '--project', 'Foo']);
    eq(otherCase.code, 0, 'cli: the argument Done and --column done are the same column (exit 0)');
    const before = seen.length;
    const different = await runWahssIO(url, ['move', 'C', 'review', '--column', 'done', '--project', 'Foo']);
    eq(different.code, 1, 'cli: two different target columns exit 1');
    truthy(/two columns/.test(different.err) && /review/.test(different.err) && /done/.test(different.err),
      'cli: the error mentions both columns');
    const none = await runWahssIO(url, ['move', 'C', '--project', 'Foo']);
    eq(none.code, 1, 'cli: move without a target column exits 1');
    truthy(/needs a column/.test(none.err), 'cli: move without a column gets a specific error');
    truthy(!/^Usage/m.test(none.err), 'cli: move without a column does not dump usage');
    const emptyFlag = await runWahssIO(url, ['move', 'C', '--column', '--project', 'Foo']);
    eq(emptyFlag.code, 1, 'cli: --column without a value (swallowed by the next flag) exits 1');
    eq(seen.length, before, 'cli: none of the error cases reached the server');
  } finally { server.close(); }
}

// `wahss pause` and `resume` do not fail against a server that lacks the route: a commit hook
// must never be stopped by the board.
{
  // The project list exists, everything else gives 404: a server not restarted since the route
  // was added.
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/api/projects' ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/projects'
      ? { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }
      : { error: 'not found' }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // resume --all always calls the server; a plain resume without a holder file does not.
    for (const args of [['pause'], ['resume', '--all']]) {
      const r = await runWahssIO(url, [...args, '--project', 'Foo']);
      eq(r.code, 0, `cli: ${args.join(' ')} against a server without the pause route exits 0`);
      truthy(/404/.test(r.err), `cli: ${args.join(' ')} ...and says why on stderr`);
    }
    // A failed release must keep the holder file, the only key to the pause. Runs in a
    // temporary git repo, with GIT_* cleared: inside a pre-commit hook an inherited GIT_DIR
    // would point git at the real repository.
    const withoutGit = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const repo = mkdtempSync(join(tmpdir(), 'wahss-cliexit-pause-'));
    spawnSync('git', ['init', '-q', repo], { env: withoutGit });
    const holderFile = join(repo, '.git', 'wahss-pause-holder');
    writeFileSync(holderFile, 'abcdef0123456789\n', 'utf8');
    const rr = await new Promise<any>(resolveRun => {
      const child = spawn('node', [WAHSS_BIN, 'resume', '--project', 'Foo'], { cwd: repo, env: { ...withoutGit, WAHSS_URL: url, WAHSS_LOCK_FILE: join(tmpdir(), `wahss-cliexit-lock-${process.pid}.json`) } });
      let err = '';
      child.stderr.on('data', d => { err += d; });
      child.on('close', code => resolveRun({ code, err }));
    });
    eq(rr.code, 0, 'cli: resume against a server that does not release exits 0');
    truthy(existsSync(holderFile), 'cli: ...and the holder file is still there, so the pause can be released later');
    rmSync(repo, { recursive: true, force: true });
  } finally { server.close(); }
}

// Nor may they fail, or hang, when the server takes the connection but never answers: a bare
// fetch waits 300 s, and every commit with it. One stub hangs on everything, the other answers
// the project list but hangs on the pause. All four runs start at once, so the block costs one
// time limit. Each has its own temporary git repo.
{
  const sentHolders = [];
  const hanging = (answerProjects) => createServer((req, res) => {
    if (answerProjects && req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
      return;
    }
    // otherwise: read the body, never answer
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => { try { const h = JSON.parse(body).holder; if (h) sentHolders.push(h); } catch { /* no body */ } });
  });
  const servers = [hanging(false), hanging(true)];
  await Promise.all(servers.map(s => new Promise<void>(r => s.listen(0, '127.0.0.1', r))));
  // The test's own limit, generous since starting node takes seconds on a busy machine. The
  // point is that the CLI gives up by its own limit, not after fetch's 300 s.
  const LIMIT_MS = 60_000;
  const withoutGit = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const repon = [];
  const run = (url, args) => new Promise<any>(resolveRun => {
    const repo = mkdtempSync(join(tmpdir(), 'wahss-cliexit-hang-'));
    repon.push(repo);
    spawnSync('git', ['init', '-q', repo], { env: withoutGit });
    const start = Date.now();
    const child = spawn('node', [WAHSS_BIN, ...args, '--project', 'Foo'], {
      cwd: repo,
      env: { ...withoutGit, WAHSS_URL: url, WAHSS_LOCK_FILE: join(tmpdir(), `wahss-cliexit-lock-${process.pid}.json`) },
    });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    const guard = setTimeout(() => child.kill('SIGKILL'), LIMIT_MS);
    child.on('close', code => { clearTimeout(guard); resolveRun({ code, err, ms: Date.now() - start, repo }); });
  });
  try {
    const cases = [];
    for (const [s, variantName] of [[servers[0], 'the project list'], [servers[1], 'the pause']] as const) {
      const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
      for (const args of [['pause'], ['resume', '--all']]) cases.push(run(url, args).then(r => ({ ...r, name: `${args.join(' ')} when ${variantName} hangs` })));
    }
    for (const r of await Promise.all(cases)) {
      eq(r.code, 0, `cli: ${r.name} exits 0`);
      truthy(r.ms < 30_000, `cli: ${r.name} gives up within the time limit (took ${r.ms} ms)`);
      truthy(/\b10 s\b/.test(r.err), `cli: ${r.name} says timeout on stderr`);
      // The server may have set the pause although the answer never came. The holder must
      // already be on disk, the same one that was sent, or resume finds no key and the project
      // stays paused until it expires.
      if (r.name === 'pause when the pause hangs') {
        const file = join(r.repo, '.git', 'wahss-pause-holder');
        const saved = existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
        truthy(saved && sentHolders.includes(saved), `cli: ${r.name} saved the holder it sent (saved ${saved}, sent ${sentHolders.join(',')})`);
      }
    }
  } finally {
    for (const s of servers) { s.closeAllConnections(); s.close(); }
    for (const repo of repon) rmSync(repo, { recursive: true, force: true });
  }
}

// `--wait` waits out a commit's pause for as long as it lasts, not only for the 60 s a lock
// gets: a commit's checks can take minutes. Waiting for a lock keeps its own short budget.
// WAHSS_WAIT_TIMEOUT_MS=5000 lowers it, so that a pause of 8 s is longer. After the pause the
// next PATCH must still meet its lock within that budget on a slow machine, so it cannot be 1
// s.
{
  const t0 = { v: 0 };
  let patchar = 0;
  let lockReleased = false;
  let releaseTheLock = true;
  let hangFirstPoll = false;
  let polls = 0;
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md', due: 0 }] });
    if (req.url.startsWith('/api/board/')) return send(200, { mtime: 1, columns: [] });
    if (req.url === '/api/pause/Foo') {
      if (hangFirstPoll && polls++ === 0) return; // never answer
      return send(200, { project: 'Foo', paused: Date.now() - t0.v < 8000 });
    }
    if (req.url === '/api/locks/Foo') return send(200, { locks: lockReleased ? [] : [{ lockId: 'L1' }] });
    if (req.method === 'PATCH') {
      req.on('data', () => {});
      req.on('end', () => {
        patchar++;
        // 1: paused. 2: a card lock that turns up after the pause. 3: through.
        if (patchar === 1) return send(423, { error: 'Foo is paused', pause: { project: 'Foo', expiresAt: Date.now() + 600_000 } });
        if (patchar === 2) { if (releaseTheLock) setTimeout(() => { lockReleased = true; }, 500); return send(423, { error: 'the card is locked', lock: { lockId: 'L1', project: 'Foo', locker: 'ui-x' } }); }
        return send(200, { card: { id: 'CARD-1', title: 'x' } });
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    t0.v = Date.now();
    const r = await runWahssIO(url, ['edit', 'CARD-1', '--body', 'x', '--project', 'Foo', '--wait'], { WAHSS_WAIT_TIMEOUT_MS: '5000' });
    eq(r.code, 0, 'cli: --wait waits out a pause longer than the lock budget, and then writes');
    eq(patchar, 3, 'cli: ...and then waits out a card lock that turned up after the pause');
    truthy(Date.now() - t0.v >= 8000, 'cli: ...after the pause really was released');

    // Waiting for a lock does not inherit the pause's limit: a lock that is never released
    // gives up after its own budget.
    patchar = 1; lockReleased = false; releaseTheLock = false;
    const start = Date.now();
    const lock = await new Promise<any>(resolveRun => {
      const child = spawn('node', [WAHSS_BIN, 'edit', 'CARD-1', '--body', 'x', '--project', 'Foo', '--wait'], { env: CLI_ENV({ WAHSS_URL: url, WAHSS_WAIT_TIMEOUT_MS: '5000' }) });
      const guard = setTimeout(() => child.kill('SIGKILL'), 60_000);
      child.on('close', code => { clearTimeout(guard); resolveRun(code); });
    });
    eq(lock, 4, 'cli: --wait on a lock that is never released exits 4');
    truthy(Date.now() - start < 30_000, `cli: ...after the lock budget, not the pause's limit (took ${Date.now() - start} ms)`);

    // A poll that hangs during the pause gives up by its own limit and polls again, or one
    // round could take 300 s.
    patchar = 0; lockReleased = false; releaseTheLock = true; hangFirstPoll = true; polls = 0; t0.v = 0;
    const hanging = await new Promise<any>(resolveRun => {
      const child = spawn('node', [WAHSS_BIN, 'edit', 'CARD-1', '--body', 'x', '--project', 'Foo', '--wait'], { env: CLI_ENV({ WAHSS_URL: url, WAHSS_WAIT_TIMEOUT_MS: '5000' }) });
      const guard = setTimeout(() => child.kill('SIGKILL'), 60_000);
      child.on('close', code => { clearTimeout(guard); resolveRun(code); });
    });
    eq(hanging, 0, 'cli: --wait gets past a poll that hangs, and writes');
    truthy(polls >= 2, `cli: ...by polling again after the time limit (${polls} polls)`);
  } finally { server.closeAllConnections(); server.close(); }
}

// Without --wait the CLI waits out a commit's pause up to 90 s and only then exits 4, so a
// call never hangs for many minutes. A card lock still needs --wait.
//
// WAHSS_PAUSE_WAIT_MS lowers the limit so each case takes seconds. "Waits it out" is tested
// with a limit far above the pause and "gives up" with a pause that never ends, so a slow
// machine cannot flip either. The pause is counted from the first PATCH, or it could end
// before a slow CLI has met it.
{
  let pauseMs = 0;
  let t0 = 0; // 0 = no PATCH yet; the pause holds until the first one comes
  let lockAfterPause = false;
  let patchar = [];
  let lockPolls = 0; // GET /api/locks/Foo, which only waiting for a lock does
  let delayMs = 0; // the PATCH response is held this long: (c) lets the 423 come after the limit
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md', due: 0 }] });
    if (req.url.startsWith('/api/board/')) return send(200, { mtime: 1, columns: [] });
    const paused = () => pauseMs > 0 && (t0 === 0 || Date.now() - t0 < pauseMs);
    if (req.url === '/api/pause/Foo') return send(200, { project: 'Foo', paused: paused() });
    if (req.url === '/api/locks/Foo') { lockPolls++; return send(200, { locks: [{ lockId: 'L1' }] }); }
    if (req.method === 'PATCH') {
      if (t0 === 0) t0 = Date.now();
      patchar.push({ wait: req.headers['x-wahss-wait'] ?? null, pauseWait: req.headers['x-wahss-pause-wait'] ?? null });
      req.on('data', () => {});
      req.on('end', async () => {
        if (delayMs > 0) await new Promise<void>(r => setTimeout(r, delayMs));
        if (paused()) return send(423, { error: 'Foo is paused', pause: { project: 'Foo', expiresAt: Date.now() + 600_000 } });
        if (lockAfterPause) return send(423, { error: 'the card is locked', lock: { lockId: 'L1', project: 'Foo', locker: 'ui-x' } });
        return send(200, { card: { id: 'CARD-1', title: 'x' } });
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = (args, env?) => {
    const start = Date.now();
    return runWahssIO(url, ['edit', 'CARD-1', '--body', 'x', '--project', 'Foo', ...args], env)
      .then(r => ({ ...r, ms: Date.now() - start }));
  };
  try {
    // (a) The default: a pause of 1.5 s is waited out without --wait.
    pauseMs = 1500; lockAfterPause = false; patchar = []; t0 = 0;
    const a = await run([]);
    eq(a.code, 0, 'cli-pause: without --wait a pause released within the limit is waited out, exit 0');
    eq(patchar.length, 2, 'cli-pause: ...with a new attempt after the release');
    truthy(/waited \d+ s for a commit in Foo/.test(a.err), `cli-pause: ...and a line on stderr says that it waited (${a.err.trim()})`);
    eq(JSON.stringify(patchar[0]), JSON.stringify({ wait: null, pauseWait: '1' }),
      'cli-pause: without --wait X-Wahss-Pause-Wait is sent but never X-Wahss-Wait (the server must not think the CLI waits for a lock)');
    // The real limit is 90 s. Waiting it out would cost that much, so it is read from the line
    // the CLI prints when it starts waiting. The lower bound of 60 s leaves room for a slow
    // start of node.
    const limit = Number((/Waiting up to (\d+) s/.exec(a.err) || [])[1]);
    truthy(limit > 60 && limit <= 90, `cli-pause: the default limit is at most 90 s, a call does not hang for minutes (the line says ${limit} s)`);

    // (b) No pause: no line about waiting.
    pauseMs = 0; patchar = []; t0 = 0;
    const b = await run([]);
    eq(b.code, 0, 'cli-pause: CONTROL a write without a pause exits 0');
    truthy(!/waited/i.test(b.err), 'cli-pause: a write that did not wait says nothing about waiting');

    // (c) The limit: a pause that is not released gives exit 4, with how long it waited and
    // that --wait waits longer. The wait is counted from the start of the command, like the
    // limit. Counted in the polling loop it would say "Waited 0 s" when a slow start uses up
    // the limit. The server holds the PATCH response past the limit to produce that case. The
    // upper bound is the process time measured from here.
    const delayC = 2500;
    pauseMs = 3_600_000; patchar = []; t0 = 0; delayMs = delayC;
    const c = await run([], { WAHSS_PAUSE_WAIT_MS: '1000' });
    delayMs = 0;
    eq(c.code, 4, 'cli-pause: a pause that is not released within the limit gives exit 4');
    truthy(c.ms >= 1000 && c.ms < 30_000, `cli-pause: ...after the limit, not at once and not after the --wait limit (took ${c.ms} ms)`);
    const expectedS = Number((/Waited (\d+) s/.exec(c.err) || [])[1]);
    truthy(expectedS * 1000 >= delayC && expectedS <= Math.ceil(c.ms / 1000),
      `cli-pause: ...and the message says how long it waited, from the start of the command (${expectedS} s of ${c.ms} ms: ${c.err.trim()})`);
    truthy(/--wait waits longer/.test(c.err), 'cli-pause: ...and that --wait waits longer');
    // With the default limit the CLI is still waiting after 3 s.
    pauseMs = 3000; patchar = []; t0 = 0;
    const c2 = await run([]);
    eq(c2.code, 0, 'cli-pause: the default limit is longer than a pause of 3 s');

    // (d) --wait keeps its longer limit: with the default lowered to 1 s it still waits out a
    // pause of 3 s.
    pauseMs = 3000; patchar = []; t0 = 0;
    const d = await run(['--wait'], { WAHSS_PAUSE_WAIT_MS: '1000' });
    eq(d.code, 0, 'cli-pause: --wait waits out a pause longer than the default limit');
    eq(JSON.stringify(patchar[0]), JSON.stringify({ wait: '1', pauseWait: '1' }), 'cli-pause: --wait sends both waiting headers');

    // (d2) --wait gives up at its own limit too, with its own message. WAHSS_PAUSE_WAIT_MAX_MS
    // lowers that limit to 1 s; the pause is never released.
    pauseMs = 3_600_000; patchar = []; t0 = 0;
    const d2 = await run(['--wait'], { WAHSS_PAUSE_WAIT_MAX_MS: '1000' });
    eq(d2.code, 4, 'cli-pause: --wait on a pause not released within its limit gives exit 4');
    truthy(d2.ms >= 1000 && d2.ms < 30_000, `cli-pause: ...after the --wait limit (took ${d2.ms} ms)`);
    truthy(/--wait gave up after \d+ s \(the limit is 1 s\)/.test(d2.err) && !/without --wait/.test(d2.err),
      `cli-pause: ...with the message for --wait, not the default one (${d2.err.trim()})`);

    // (e) A card lock after the pause gives exit 4 right away without --wait. "Did not wait"
    // means that the lock was never polled, not a time: a time limit fails on a slow machine,
    // while waiting for a lock polls every second whatever the load.
    pauseMs = 1500; lockAfterPause = true; patchar = []; t0 = 0; lockPolls = 0;
    const e = await run([], { WAHSS_WAIT_TIMEOUT_MS: '20000' });
    eq(e.code, 4, 'cli-pause: a card lock after the pause gives exit 4 without --wait');
    eq(lockPolls, 0, `cli-pause: ...without waiting for the lock, which was never polled (took ${e.ms} ms)`);
    truthy(/locked/i.test(e.err) && !/Waiting up to 60 s/.test(e.err), 'cli-pause: ...with the lock\'s message, not about waiting for it');
    truthy(patchar.every(h => h.wait === null), 'cli-pause: ...and X-Wahss-Wait was never sent');
  } finally { server.closeAllConnections(); server.close(); }
}

// Auto-archiving is reported. The server trims Done as a side effect of the write, and whoever
// trusts the CLI's output must see where a card went. On stderr, so scripts that parse stdout
// are not affected.
{
  const { server, url } = await startBodyStub({
    postBody: {
      created: { id: 'new-card', column: 'backlog' },
      archived: [{ id: 'old-card', title: 'Old card' }],
    },
  });
  try {
    const r = await runWahssIO(url, ['add', 'New card', '--project', 'Foo']);
    eq(r.code, 0, 'cli: add with auto-archiving exits 0');
    truthy(/archived "Old card"/.test(r.err),
      'cli: an auto-archived card is reported on stderr by title');
    truthy(/old-card/.test(r.err), 'cli: the report names the archived id');
    eq(r.out, 'new-card\tNew card\n',
      'cli: stdout is not affected by the archive report (id<TAB>title)');
  } finally { server.close(); }
}

// Ids never change. An older server may still send a different previousId; the CLI must not
// report it.
{
  const { server, url } = await startBodyStub({
    patchBody: { card: { id: 'card-id', title: 'New title' }, previousId: 'other-id' },
  });
  try {
    const r = await runWahssIO(url, ['edit', 'card-id', '--title', 'New title', '--project', 'Foo']);
    eq(/new id/i.test(r.err), false, 'cli: no id change is reported, not even against an older server');
    eq(r.out, 'card-id\tNew title\n', 'cli: stdout carries the card\'s id');
  } finally { server.close(); }
}

// ── A CLI newer than the server ──
// The CLI is always the latest code, the server only after a restart. Express ignores fields
// it does not know, so a new flag would silently do nothing. This stub controls the
// /api/projects response and can play both a server that announces its fields and one too old
// to do it.
function startCapStub({ writeFields }) {
  const seen = [];
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/projects') {
      const payload: any = { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }] };
      if (writeFields) payload.writeFields = writeFields;   // left out = an old server
      return send(200, payload);
    }
    if (req.method === 'PATCH' || req.method === 'POST') {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { /* empty body */ }
        seen.push({ method: req.method, url: req.url, body: parsed });
        send(200, { card: { id: 'C', title: 'T' }, created: { id: 'C', column: 'backlog' } });
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  return new Promise<any>(r => server.listen(0, '127.0.0.1', () => {
    r({ server, seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  }));
}

// The fields a server accepted before it began to announce them (without `section`).
const PRE_SECTION_FIELDS = {
  'cards.patch': ['title', 'description', 'column', 'position', 'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime'],
  'cards.create': ['title', 'description', 'column', 'position', 'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime'],
};

// (1) The server announces its fields but lacks `section`: the CLI fails before the request.
{
  const { server, seen, url } = await startCapStub({ writeFields: PRE_SECTION_FIELDS });
  try {
    const r = await runWahssIO(url, ['move', 'C', 'backlog', '--section', '💡 Ideas', '--project', 'Foo']);
    eq(r.code, 1, 'skew: --section on a server without support for it exits 1');
    truthy(/does not know section\b/.test(r.err), 'skew: the error names the field');
    truthy(/launchctl kickstart/.test(r.err), 'skew: the error says how to fix it');
    eq(seen.length, 0, 'skew: no write is sent (a silent no-op is impossible)');
  } finally { server.close(); }
}

// (2) The server announces nothing. The CLI falls back on the frozen list and sees that
// `section` is newer.
{
  const { server, seen, url } = await startCapStub({ writeFields: null });
  try {
    const r = await runWahssIO(url, ['add', 'X', '--section', 'Decided', '--project', 'Foo']);
    eq(r.code, 1, 'skew: --section on a server that announces no fields exits 1');
    // Here the CLI does not know that the field is missing, only that nothing is announced, so
    // the message must say "may". Required by the word itself: "does not contain X" would pass
    // whatever the message claims.
    truthy(/may be older/.test(r.err), 'skew: the error expresses uncertainty, not a fact');
    truthy(!/\bdoes not know\b/.test(r.err),
      'skew: the error does not claim that the server lacks the field (it may support it)');
    truthy(/and ignore it\. Nothing was sent/.test(r.err), 'skew: the error explains what could have happened otherwise');
    eq(seen.length, 0, 'skew: no write is sent to an old server either');
  } finally { server.close(); }
}

// (3) Counter-check: a field that old servers know goes through.
{
  const { server, seen, url } = await startCapStub({ writeFields: null });
  try {
    const r = await runWahssIO(url, ['edit', 'C', '--värde', 'hög', '--project', 'Foo']);
    eq(r.code, 0, 'skew: an old field on an old server goes through');
    eq(seen.length, 1, 'skew: ...and the write really is sent');
  } finally { server.close(); }
}

// (3b) Every write command needs the guard, not only add and move. The server announces an
// empty list per endpoint, so any field a command sends is unknown.
{
  const empty = {
    'cards.patch': [], 'cards.create': [], 'headers.create': [],
    'columns.create': [], 'lock.create': [],
  };
  const cases = [
    [['edit', 'C', '--body', 'x'], 'edit'],
    [['header', 'add', 'Heading', '--column', 'backlog'], 'header add'],
    [['column', 'add', 'waiting'], 'column add'],
    [['begin', 'C', '--reason', 'test'], 'begin'],
  ];
  for (const [args, label] of cases) {
    const { server, seen, url } = await startCapStub({ writeFields: empty });
    try {
      const r = await runWahssIO(url, [...args, '--project', 'Foo']);
      eq(r.code, 1, `skew: ${label} has the guard (exits 1)`);
      eq(seen.length, 0, `skew: ${label} sends no request`);
    } finally { server.close(); }
  }
}

// (4) Counter-check: when the server announces `section` the write goes through.
{
  const withSection = { 'cards.patch': [...PRE_SECTION_FIELDS['cards.patch'], 'section'] };
  const { server, seen, url } = await startCapStub({ writeFields: withSection });
  try {
    const r = await runWahssIO(url, ['move', 'C', 'backlog', '--section', 'Decided', '--project', 'Foo']);
    eq(r.code, 0, 'skew: --section on a server that supports it goes through');
    eq(seen[0]?.body?.section, 'Decided', 'skew: ...and the field is sent word for word');
  } finally { server.close(); }
}

// ── The whole endpoint is missing ──
// Without this check the call would go out and give a bare 404 that says nothing about an old
// server. `apply` is the right probe: it is not in LEGACY_SERVER_FIELDS, since it is newer
// than that list.
const applyFile = join(tmpdir(), `wahss-apply-endpointtest-${process.pid}.json`);
writeFileSync(applyFile, JSON.stringify({ ops: [{ op: 'add', title: 'X' }] }));

try {
  // (5) The server announces its endpoints but lacks `apply`, so the CLI knows that the server
  // is older.
  {
    const { server, seen, url } = await startCapStub({ writeFields: PRE_SECTION_FIELDS });
    try {
      const r = await runWahssIO(url, ['apply', applyFile, '--project', 'Foo']);
      eq(r.code, 1, 'skew: an unknown endpoint on a server that announces its endpoints exits 1');
      truthy(/does not know apply\b/.test(r.err), 'skew: the error names the endpoint');
      truthy(/launchctl kickstart/.test(r.err), 'skew: the error says how to fix it');
      eq(seen.length, 0, 'skew: no request is sent (no bare 404)');
    } finally { server.close(); }
  }

  // (5b) `wahss init` sends an empty body, so only the check of the endpoint can catch it. A
  // bare 404 would look like one of the route's own.
  {
    const { server, seen, url } = await startCapStub({ writeFields: PRE_SECTION_FIELDS });
    try {
      const r = await runWahssIO(url, ['init', '--project', 'Foo']);
      eq(r.code, 1, 'skew: init on a server without plan.create exits 1');
      truthy(/does not know plan\.create/.test(r.err), 'skew: the init error names the endpoint');
      eq(seen.length, 0, 'skew: init sends no request to a server without the route');
    } finally { server.close(); }
  }

  // (6) The old server announces nothing, and `apply` is not in the frozen list. The CLI
  // cannot know that the route is missing, so the message says "may".
  {
    const { server, seen, url } = await startCapStub({ writeFields: null });
    try {
      const r = await runWahssIO(url, ['apply', applyFile, '--project', 'Foo']);
      eq(r.code, 1, 'skew: an unknown endpoint on an old server exits 1');
      truthy(/may be older than apply/.test(r.err),
        'skew: the error expresses uncertainty about the endpoint');
      truthy(!/\bdoes not know\b/.test(r.err),
        'skew: the error does not state that the route is missing');
      truthy(/launchctl kickstart/.test(r.err), 'skew: the error says how to fix it');
      eq(seen.length, 0, 'skew: no request is sent to an old server either');
    } finally { server.close(); }
  }

  // (7) Counter-check: an endpoint that is announced goes through all the way.
  {
    const withApply = { ...PRE_SECTION_FIELDS, apply: ['ops', 'mtime'] };
    const { server, seen, url } = await startCapStub({ writeFields: withApply });
    try {
      const r = await runWahssIO(url, ['apply', applyFile, '--project', 'Foo']);
      eq(r.code, 0, 'skew: a known endpoint goes through');
      eq(seen.length, 1, 'skew: ...and the request really is sent');
    } finally { server.close(); }
  }
} finally {
  rmSync(applyFile, { force: true });
}

// ── `list --due` on a server that cannot answer ──
// An old server answers 200 without `due`. An empty list would read as "nothing is overdue",
// so the CLI has to fail loudly.
{
  const { server, url } = await startStub({ patchStatus: 200, patchBody: {} }); // a boardBody without due
  try {
    const r = await runWahssIO(url, ['list', '--due', '--project', 'Foo']);
    eq(r.code, 1, 'due: --due on a server without the due field exits 1');
    eq(r.out, '', 'due: no empty list is printed to stdout (a silent zero is impossible)');
    truthy(/older than wahss/.test(r.err), 'due: the error says that the server is older');
    truthy(/launchctl kickstart/.test(r.err), 'due: the error says how to fix it');
  } finally { server.close(); }
}

// Counter-check: with the field, the rows are printed as id<TAB>column<TAB>planned<TAB>title.
{
  const boardBody = {
    mtime: 1,
    columns: [],
    due: [
      { id: '2026-01-01:aaa', column: 'backlog', planned: '2026-01-02', title: 'Card A' },
      { id: '2026-01-01:bbb', column: 'review', planned: '2026-01-03', title: 'Card B' },
    ],
  };
  const { server, url } = await startStub({ patchStatus: 200, patchBody: {}, boardBody });
  try {
    const r = await runWahssIO(url, ['list', '--due', '--project', 'Foo']);
    eq(r.code, 0, 'due: --due on a server with the due field exits 0');
    eq(r.out, '2026-01-01:aaa\tbacklog\t2026-01-02\tCard A\n2026-01-01:bbb\treview\t2026-01-03\tCard B\n',
      'due: stdout is id<TAB>column<TAB>planned<TAB>title');
    // The server owns the selection and the CLI never recomputes it: two rows from the server
    // are two rows out, whatever the dates are.
    const rFilter = await runWahssIO(url, ['list', '--due', '--column', 'review', '--project', 'Foo']);
    eq(rFilter.out, '2026-01-01:bbb\treview\t2026-01-03\tCard B\n',
      'due: --column filters the list instead of being ignored');
  } finally { server.close(); }
}

// ── The same for `wahss projects` ──
{
  const { server, url } = await startCapStub({ writeFields: WRITE_FIELDS });
  try {
    const r = await runWahssIO(url, ['projects']);
    // Loud but not blocking: the projects and columns are valid, only the due count is
    // missing, and a script that runs this on every start should not fail because the server
    // lags behind.
    eq(r.code, 0, 'due/projects: a server without the due field does not fail the command');
    truthy(/^Foo\t/m.test(r.out), 'due/projects: the rows are printed anyway (valid data)');
    truthy(!/due:/.test(r.out), 'due/projects: ...but without a due column');
    truthy(/WARNING/.test(r.err), 'due/projects: a missing due count is warned about loudly on stderr');
    truthy(/older than wahss/.test(r.err), 'due/projects: the warning says that the server is older');
    truthy(/launchctl kickstart/.test(r.err), 'due/projects: the warning says how to fix it');
  } finally { server.close(); }
}

// Counter-check: `due: null`, a file that cannot be read, is not the same as a missing field.
{
  const seen = [];
  const server = createServer((req, res) => {
    const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/projects') {
      return send(200, {
        writeFields: WRITE_FIELDS,
        projects: [
          { name: 'Healthy', exists: true, counts: { backlog: 2 }, due: 2, path: '/tmp/a/PLAN.md' },
          { name: 'Empty', exists: true, counts: { backlog: 1 }, due: 0, path: '/tmp/c/PLAN.md' },
          { name: 'Broken', exists: false, counts: null, due: null, path: '/tmp/b/PLAN.md' },
        ],
      });
    }
    send(404, { error: 'no' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const r = await runWahssIO(url, ['projects']);
    eq(r.code, 0, 'due/projects: due:null does not fail the command');
    // No warning against a server that has the field: one that is always there is soon
    // ignored.
    truthy(!/WARNING/.test(r.err), 'due/projects: no warning against a server that has the field');
    truthy(/Healthy\tOK\tbacklog:2 due:2/.test(r.out), 'due/projects: the count is printed for a healthy project');
    // Zero must show: hidden, "nothing overdue" looks like "this server cannot count".
    truthy(/Empty\tOK\tbacklog:1 due:0/.test(r.out), 'due/projects: due:0 is printed, not hidden');
    truthy(/Broken\tMISSING\t–\n/.test(r.out), 'due/projects: a project that cannot be read gets no due column');
    eq(seen.length, 0, 'due/projects: no writes');
  } finally { server.close(); }
}

// `wahss begin` when the lock cannot be recorded and the server also refuses to release it:
// still an error and no success line, and the message says that the lock was taken but not
// recorded, not the error from the DELETE.
{
  const server = createServer((req, res) => {
    const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/projects') {
      return send(200, { writeFields: WRITE_FIELDS, projects: [{ name: 'Stub', exists: true, counts: {}, due: 0, path: '/tmp/stub/PLAN.md' }] });
    }
    if (req.method === 'POST' && req.url === '/api/lock') {
      return send(200, { lock: { lockId: 'L-stub', expiresAt: Date.now() + 30000 } });
    }
    // Refuses to release, like a server that restarts in the middle of the command.
    if (req.method === 'DELETE') return send(500, { error: 'stub refuses DELETE' });
    send(404, { error: 'no' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const unwritable = join(tmpdir(), `wahss-cliexit-blocker-${process.pid}`);
  writeFileSync(unwritable, 'x', 'utf8');
  try {
    const r = await runWahssIO(url, ['begin', 'SOMETHING-CARD', '--project', 'Stub'], {
      WAHSS_LOCK_FILE: join(unwritable, 'under', 'lock.json'),
    });
    eq(r.code, 1, 'begin-fail: a lock that cannot be recorded exits 1 also when the DELETE fails');
    truthy(/could not be recorded/.test(r.err), 'begin-fail: the error says that the lock was taken but could not be recorded');
    truthy(!/TTL \d+s/.test(r.out), 'begin-fail: no success line on stdout');
  } finally {
    server.close();
    rmSync(unwritable, { force: true });
  }
}

// ── `wahss end` with a card id ──
// It takes its lock from the lock file, not from the argument, so an id is only a check:
// ignoring a wrong one would confirm something the caller did not mean.
{
  const server = createServer((req, res) => {
    const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/projects') {
      return send(200, { writeFields: WRITE_FIELDS, projects: [{ name: 'Stub', exists: true, counts: {}, due: 0, path: '/tmp/stub/PLAN.md' }] });
    }
    if (req.method === 'DELETE' && req.url.startsWith('/api/lock/')) return send(200, { ok: true });
    send(404, { error: 'no' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const lockFile = join(tmpdir(), `wahss-endtest-lock-${process.pid}.json`);
  const plant = () => writeFileSync(lockFile, JSON.stringify({ lockId: 'L-1', project: 'Stub', cardId: 'CARD-A' }), 'utf8');
  try {
    // The wrong id fails and names what is really held.
    plant();
    const error = await runWahssIO(url, ['end', 'CARD-B'], { WAHSS_LOCK_FILE: lockFile });
    eq(error.code, 1, 'end: the wrong card id exits 1 instead of silently releasing another lock');
    truthy(/CARD-A/.test(error.err), 'end: the error names the card that is held');
    truthy(/without an id/.test(error.err), 'end: the error says that the command takes no id');

    // COUNTER-CHECK 1: the right id works.
    plant();
    const right = await runWahssIO(url, ['end', 'CARD-A'], { WAHSS_LOCK_FILE: lockFile });
    eq(right.code, 0, 'end: the right card id goes through');
    truthy(/released\tL-1\tCARD-A/.test(right.out), 'end: ...and releases the lock');

    // COUNTER-CHECK 2: without an argument.
    plant();
    const without = await runWahssIO(url, ['end'], { WAHSS_LOCK_FILE: lockFile });
    eq(without.code, 0, 'end: without an argument it goes through');

    // No lock and an id: not an error, but the argument is mentioned.
    rmSync(lockFile, { force: true });
    const empty = await runWahssIO(url, ['end', 'CARD-B'], { WAHSS_LOCK_FILE: lockFile });
    eq(empty.code, 0, 'end: having no active lock is not an error');
    truthy(/was not used/.test(empty.out), 'end: ...but the output says that the argument was ignored');
  } finally {
    server.close();
    rmSync(lockFile, { force: true });
  }
}


// `wahss begin --ttl` without a value would become true, then NaN, and the server would fall
// back to 30 s with exit 0. begin has no heartbeat, so such a lock dies in the middle of the
// work. It takes a server that answers: on a dead port the exit code is 1 anyway.
{
  const seen = [];
  const server = createServer((req, res) => {
    const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/projects') {
      return send(200, { writeFields: WRITE_FIELDS, projects: [{ name: 'Stub', exists: true, counts: {}, due: 0, path: '/tmp/stub/PLAN.md' }] });
    }
    if (req.method === 'POST' && req.url === '/api/lock') {
      let body = '';
      req.on('data', d => { body += d; });
      req.on('end', () => {
        seen.push(JSON.parse(body || '{}'));
        send(200, { lock: { lockId: 'L-ttl', expiresAt: Date.now() + 90000 } });
      });
      return;
    }
    send(404, { error: 'no' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const lockFile = join(tmpdir(), `wahss-ttltest-lock-${process.pid}.json`);
  try {
    // A forgotten value: --ttl swallows --project and becomes a boolean.
    const forgotten = await runWahssIO(url, ['begin', 'CARD-A', '--ttl', '--project', 'Stub'], { WAHSS_LOCK_FILE: lockFile });
    eq(forgotten.code, 1, 'ttl: --ttl without a value exits 1');
    truthy(/--ttl needs a value/.test(forgotten.err), 'ttl: the error is about the ttl');
    eq(seen.length, 0, 'ttl: fails before the request, no lock is taken');

    // Not a number.
    const junk = await runWahssIO(url, ['begin', 'CARD-A', '--ttl', 'abc', '--project', 'Stub'], { WAHSS_LOCK_FILE: lockFile });
    eq(junk.code, 1, 'ttl: --ttl abc exits 1');
    truthy(/whole number/.test(junk.err), 'ttl: the error says that a whole number is needed');
    eq(seen.length, 0, 'ttl: something that is not a number also fails before the request');

    // Zero and negative numbers too: the server falls back to 30 s on anything not above 0.
    for (const bad of ['0', '-5']) {
      const r = await runWahssIO(url, ['begin', 'CARD-A', '--ttl', bad, '--project', 'Stub'], { WAHSS_LOCK_FILE: lockFile });
      eq(r.code, 1, `ttl: --ttl ${bad} exits 1 (the server would silently use 30 s)`);
      truthy(/whole number, 1 or more/.test(r.err), `ttl: the error for ${bad} mentions the lower limit`);
    }
    eq(seen.length, 0, 'ttl: neither 0 nor a negative number reaches the server');

    // COUNTER-CHECK: a valid value reaches the server as a number.
    const valid = await runWahssIO(url, ['begin', 'CARD-A', '--ttl', '3600', '--project', 'Stub'], { WAHSS_LOCK_FILE: lockFile });
    eq(valid.code, 0, 'ttl: a valid --ttl 3600 exits 0');
    eq(seen[0]?.ttlSeconds, 3600, 'ttl: the value is sent as a number, not a string');
  } finally {
    server.close();
    rmSync(lockFile, { force: true });
  }
}


// ── Outcome unknown: the connection breaks after the write was sent ──
// If the call reached the server the outcome is unknown and must be reported so. "Nothing was
// saved" is only true when the call never arrived; said wrongly, the caller creates the card
// again and gets two.
{
  // (a) The server takes the POST and closes the connection without an answer.
  const received = [];
  const server = createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
    }
    req.resume();
    req.on('end', () => { received.push({ method: req.method, url: req.url }); req.socket.destroy(); });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await runWahssIO(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, ['add', 'Duplicate risk', '--project', 'Foo']);
    eq(r.code, 1, 'unknown outcome: a connection broken after the POST was sent exits 1');
    truthy(/unknown outcome/.test(r.err), 'unknown outcome: the error says that the outcome is unknown');
    truthy(/MAY have been saved/.test(r.err) && /wahss show|wahss list/.test(r.err), 'unknown outcome: the error tells the caller to check first');
    truthy(!/did not answer/.test(r.err), 'unknown outcome: the error does not suggest a hand edit or claim that the server was not reached');
    truthy(/after 1 attempt\b/.test(r.err), 'unknown outcome: the error gives the real number of attempts');
    eq(received.filter(m => m.method === 'POST').length, 1, 'unknown outcome: the POST is sent exactly once (no duplicate from the CLI)');
  } finally { server.close(); server.closeAllConnections(); }
}
{
  // Another program on the port redirects. It must not get the card to pass on.
  const reached = [];
  const elsewhere = createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ columns: [], projects: [] }));
  });
  await new Promise<void>(r => elsewhere.listen(0, '127.0.0.1', r));
  const server = createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
    }
    res.writeHead(307, { Location: `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}${req.url}` });
    res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const args of [['add', 'Secret'], ['list'], ['list', '--archive'], ['search', 'x']]) {
      const r = await runWahssIO(url, [...args, '--project', 'Foo']);
      if (args[0] !== 'search') eq(r.code, 1, `redirect: wahss ${args.join(' ')} exits 1`);
    }
    await runWahssIO(url, ['pause', '--project', 'Foo']);
    eq(reached.join(), '', 'redirect: nothing is sent on to the other address');
  } finally { for (const s of [server, elsewhere]) { s.close(); s.closeAllConnections(); } }
}
{
  // Another program on the port. `routes` gives the kind of answer for the project list and for
  // everything else.
  const html = (res, status = 200) => { res.writeHead(status, { 'Content-Type': 'text/html' }); res.end('<h1>Hello</h1>'); };
  const other = (res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); };
  const redirect = (res) => { res.writeHead(302, { Location: 'http://127.0.0.1:1/' }); res.end(); };
  const own = (res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
  };
  const cut = (res) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' }); res.write('{'); setTimeout(() => res.destroy(), 50); };
  const against = async (list, rest, args) => {
    let posts = 0;
    const server = createServer((req, res) => {
      if (req.method !== 'GET') posts++;
      req.resume();
      req.on('end', () => (req.url === '/api/projects' ? list : rest)(res));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try { return { ...await runWahssIO(url, [...args, '--project', 'Foo']), posts, url }; } finally { server.close(); server.closeAllConnections(); }
  };
  const foreign = (r, label) => {
    eq(r.code, 1, `${label}: exits 1`);
    truthy(r.err.includes(`something other than Wahssboard answers at ${r.url}`) && /WAHSS_URL/.test(r.err) && !/Cannot read|wahss start/.test(r.err), `${label}: says so, and how to change the port (${r.err.trim()})`);
  };
  for (const [name, list] of [['HTML', html], ['404 with HTML', res => html(res, 404)], ['other JSON', other], ['a redirect', redirect]] as [string, any][]) {
    for (const args of [['list'], ['add', 'Kort'], ['pause']]) foreign(await against(list, list, args), `another program, ${name}, wahss ${args[0]}`);
    const r = await against(list, list, ['resume']);
    eq(r.code, 0, `another program, ${name}: wahss resume still exits 0`);
    truthy(/something other than Wahssboard/.test(r.err), `another program, ${name}: wahss resume says so (${r.err.trim()})`);
  }
  foreign(await against(own, html, ['list']), 'the board is HTML');
  for (const [name, answer] of [['HTML', html], ['an answer that was cut off', cut]] as [string, any][]) {
    const r = await against(own, answer, ['add', 'Kort']);
    eq([r.code, r.posts].join(), '1,1', `a write gets ${name}: exits 1 after one attempt`);
    truthy(/unknown outcome/.test(r.err) && /MAY have been saved/.test(r.err) && r.out === '', `a write gets ${name}: the outcome is unknown (${r.err.trim()})`);
  }
  foreign(await against(own, html, ['pause']), 'the pause is answered with HTML');
  const failing = await against(res => html(res, 500), html, ['pause']);
  eq(failing.code, 0, 'a page with 500, as Express sends: wahss pause exits 0');
  // The commit hook relies on this.
  const closed = await runWahssIO('http://127.0.0.1:1', ['pause', '--project', 'Foo']);
  truthy(closed.code === 0 && /did not answer/.test(closed.err) && /No pause was taken/.test(closed.err), `a server that is down: wahss pause exits 0 (${closed.err.trim()})`);
  // In some sandboxes a running server looks as if it is down, so an agent hears about both.
  const closing = createServer();
  await new Promise<void>(r => closing.listen(0, '127.0.0.1', r));
  const closedPort = (closing.address() as AddressInfo).port;
  await new Promise(r => closing.close(r));
  const nobody = Object.fromEntries(AGENT_ENV.map(name => [name, '']));
  for (const args of [['list', '--project', 'Foo'], ['search', 'x', '--project', 'Foo']]) {
    const agent = await runWahssIO(`http://127.0.0.1:${closedPort}`, args, { ...nobody, CODEX_THREAD_ID: 'x' });
    truthy(agent.code === 1 && /ECONNREFUSED/.test(agent.err) && /wahss start|launchctl/.test(agent.err) && /if this command ran in a sandbox/.test(agent.err), `the server is down: an agent hears about the sandbox too, wahss ${args[0]} (${agent.err.trim()})`);
    const person = await runWahssIO(`http://127.0.0.1:${closedPort}`, args, nobody);
    truthy(person.code === 1 && /ECONNREFUSED/.test(person.err) && /wahss start|launchctl/.test(person.err) && !/sandbox/.test(person.err), `the server is down: a person does not, wahss ${args[0]}`);
  }
  // The real thing, where the system has it.
  if (process.platform === 'darwin') {
    const boxed = (...args: string[]) => spawnSync('sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', 'node', WAHSS_BIN, ...args], { encoding: 'utf8', env: CLI_ENV({ ...nobody, WAHSS_URL: `http://localhost:${closedPort}` }) });
    const r = boxed('list', '--project', 'Foo');
    truthy(r.status === 1 && /sandbox without network access/.test(r.stderr) && !/wahss start|launchctl/.test(r.stderr), `in a sandbox: the advice is to leave it (${r.stderr.trim()})`);
    const p = boxed('pause', '--project', 'Foo');
    truthy(p.status === 0 && /EPERM/.test(p.stderr) && /No pause was taken/.test(p.stderr), `in a sandbox: wahss pause exits 0 and shows the cause (${p.stderr.trim()})`);
  }
}
{
  // (b) The server answers the project list and then closes: the POST is refused and never
  // arrives, so "nothing was saved" is true.
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
    server.close();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const r = await runWahssIO(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, ['add', 'Never arrived', '--project', 'Foo']);
  eq(r.code, 1, 'not reached: a refused connection exits 1');
  truthy(/did not answer/.test(r.err) && /nothing was saved/.test(r.err), 'not reached: the error says that nothing was saved');
  truthy(/ECONNREFUSED/.test(r.err), 'not reached: the error shows the real cause, not only "fetch failed"');
  // A port that fetch refuses, as browsers do. The server can run there, so "start it" would be wrong.
  const blocked = await runWahssIO('http://127.0.0.1:5061', ['list'], {}, process.cwd());
  truthy(blocked.code === 1 && /refuse the port in http:\/\/127\.0\.0\.1:5061/.test(blocked.err) && !/did not answer/.test(blocked.err), `a port that browsers refuse: says so (${blocked.err.trim()})`);
}
{
  // (c) A read never writes, so the error must not claim that a write may have gone through.
  // GET is retried.
  let cut = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
    }
    cut++;
    req.socket.destroy();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await runWahssIO(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, ['list', '--project', 'Foo']);
    eq(r.code, 1, 'read: a broken connection exits 1');
    truthy(/did not answer/.test(r.err) && !/unknown outcome|MAY have been saved|nothing was saved/.test(r.err),
      'read: the error does not talk about writes');
    eq(cut, 3, 'read: GET is retried');
  } finally { server.close(); server.closeAllConnections(); }
}
{
  // (d) The first PATCH reaches the server, which closes, like one that writes, crashes and
  // restarts. The retries are refused, but the outcome is still unknown: every attempt counts,
  // not only the last.
  const patchar = [];
  const server = createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
    }
    req.on('data', () => {});
    req.on('end', () => { patchar.push(req.method); req.socket.destroy(); server.close(); });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const r = await runWahssIO(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, ['edit', 'C', '--title', 'New name', '--project', 'Foo']);
  eq(r.code, 1, 'reached, then refused: exit 1');
  truthy(/unknown outcome/.test(r.err) && !/nothing was saved/.test(r.err),
    'reached, then refused: an attempt that reached the server makes the outcome unknown, even if the last one was refused');
  eq(patchar.length, 1, 'reached, then refused: the server received one PATCH');
}
{
  // (e) --append-body adds text, so a retry after an attempt that reached the server could
  // double it. Never retried.
  const patchar = [];
  const server = createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
    }
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => { patchar.push(raw); req.socket.destroy(); });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await runWahssIO(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, ['edit', 'C', '--append-body', 'Addition', '--project', 'Foo']);
    eq(r.code, 1, 'append: exit 1');
    eq(patchar.length, 1, 'append: --append-body is sent exactly once, no retry that could double the text');
    truthy(/unknown outcome/.test(r.err), 'append: the outcome is reported as unknown');
  } finally { server.close(); server.closeAllConnections(); }
}
{
  // (f) The first PATCH gets 500, so the server may have written before the error, and then it
  // closes. The retries are refused, but the outcome is unknown.
  const server = createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS }));
    }
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(500, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: 'crash after write' }));
      server.close();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const r = await runWahssIO(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, ['edit', 'C', '--title', 'New name', '--project', 'Foo']);
  eq(r.code, 1, '5xx, then refused: exit 1');
  truthy(/unknown outcome/.test(r.err) && !/nothing was saved/.test(r.err), '5xx, then refused: a 5xx answer makes the outcome unknown');
}


// ── Hints after a write ──
// A hint never changes the outcome. Exit code and stdout are the same with and without one,
// and a broken or missing board in the response gives silence, never exit 1 after the card was
// created, since the caller would create it again.
{
  const card = (id, title, extra = {}) => ({ id, title, description: '', isHeader: false, raw: `### ${title}\n`, ...extra });
  const heading = (id, title, raw = `### ${title}\n`) => ({ id, title, description: '', isHeader: true, raw });
  // Unrelated cards: the weight measures how rare a word is and needs a board of some size.
  const fill = ['alfa', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliett']
    .map(w => card(`fill-${w}`, `Filler ${w}the card`));
  const columns = ({ emptyHeading = false, note = false } = {}) => [
    { id: 'backlog', cards: [
      card('timer', 'The coffee timer does not ring after a restart'),
      ...fill,
      ...(emptyHeading ? [heading('h:empty', 'Empty')] : []),
      ...(note ? [heading('h:note', 'Note', '### Note\n<!-- rule -->\n')] : []),
      heading('h:full', 'Full'), card('under', 'Card under the heading'),
    ] },
    { id: 'done', cards: [] },
  ];
  const newCard = card('new', 'The coffee timer is silent after a restart');
  const withNew = c => [{ ...c[0], cards: [newCard, ...c[0].cards] }, c[1]];

  let boardAnswer = { columns: columns() }, writeAnswer = {}, boardGets = 0;
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); };
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS });
    if (req.method === 'GET' && req.url.startsWith('/api/board/')) {
      boardGets++;
      return send(200, boardAnswer);
    }
    req.on('data', () => {});
    req.on('end', () => send(200, writeAnswer));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // add with a hit
    writeAnswer = { created: { id: 'new', column: 'backlog' }, columns: withNew(columns()) };
    let r = await runWahssIO(url, ['add', 'The coffee timer is silent after a restart', '--project', 'Foo']);
    eq(r.code, 0, 'hint: add with a hit exits 0');
    eq(r.out, 'new\tThe coffee timer is silent after a restart\n', 'hint: add with a hit leaves stdout alone');
    truthy(/related open cards/.test(r.err) && /timer\tbacklog\t/.test(r.err), 'hint: add with a hit names the card on stderr');
    truthy(/wahss delete new/.test(r.err), 'hint: add with a hit shows how to remove the new card');
    // --no-related silences it
    r = await runWahssIO(url, ['add', 'The coffee timer is silent after a restart', '--no-related', '--project', 'Foo']);
    eq(r.code, 0, 'hint: add --no-related exits 0');
    truthy(!/related open cards/.test(r.err), 'hint: --no-related silences the hint');
    eq(r.out, 'new\tThe coffee timer is silent after a restart\n', 'hint: --no-related does not swallow the title');
    r = await runWahssIO(url, ['add', 'X', '--no-related=false', '--project', 'Foo']);
    eq(r.code, 1, 'hint: --no-related=false fails (the flag takes no value)');
    // add without a hit
    writeAnswer = { created: { id: 'frames', column: 'backlog' }, columns: [{ id: 'backlog', cards: [card('frames', 'Photo frames'), ...columns()[0].cards] }] };
    r = await runWahssIO(url, ['add', 'Photo frames', '--project', 'Foo']);
    truthy(r.code === 0 && !/related open cards/.test(r.err), 'hint: add without a hit is silent');
    // a broken board in the response
    for (const broken of ['not a list', [{ id: 'backlog', cards: [null, 5] }], [null]]) {
      writeAnswer = { created: { id: 'new', column: 'backlog' }, columns: broken };
      r = await runWahssIO(url, ['add', 'The coffee timer is silent after a restart', '--project', 'Foo']);
      eq(r.code, 0, `hint: broken columns (${JSON.stringify(broken)}) still give exit 0`);
      eq(r.out, 'new\tThe coffee timer is silent after a restart\n', 'hint: ...and stdout is untouched');
    }

    // Emptied headings: the CLI only shows the server's emptiedSections and works nothing out
    // itself, so an empty heading in columns gives no hint.
    const emptied = [{ id: 'h:empty', title: 'Empty', column: 'backlog' }];
    const countGet = () => { boardGets = 0; };
    const ops = join(mkdtempSync(join(tmpdir(), 'wahss-hint-')), 'ops.json');
    writeFileSync(ops, JSON.stringify({ ops: [{ op: 'archive', id: 'x' }] }));
    const writeCommands = [
      ['archive', 'x'], ['delete', 'x'], ['apply', ops],
      ['move', 'x', 'done'], ['edit', 'x', '--title', 'Y'],
    ];
    for (const args of writeCommands) {
      writeAnswer = { card: { id: 'x', title: 'X' }, columns: columns({ emptyHeading: true }), results: [], emptiedSections: emptied };
      countGet();
      r = await runWahssIO(url, [...args, '--project', 'Foo']);
      eq(r.code, 0, `hint: ${args[0]} with an emptied heading exits 0`);
      eq((r.err.match(/wahss delete h:empty/g) || []).length, 1, `hint: ${args[0]} suggests once that the emptied heading is removed`);
      eq(boardGets, 0, `hint: ${args[0]} fetches no board after the write`);
      writeAnswer = { card: { id: 'x', title: 'X' }, columns: columns({ emptyHeading: true }), results: [], emptiedSections: [] };
      r = await runWahssIO(url, [...args, '--project', 'Foo']);
      eq(r.code === 0 && /section heading/.test(r.err), false,
        `hint: ${args[0]}, an empty heading in columns but none emptied gives no hint`);
    }
    writeAnswer = { card: { id: 'x', title: 'X' }, emptiedSections: emptied };
    r = await runWahssIO(url, ['move', 'x', 'done', '--project', 'Foo']);
    eq(r.out, 'x\tdone\tX\n', 'hint: move with an emptied heading leaves stdout alone');
    // A broken field: silence, exit 0, stdout untouched.
    for (const broken of ['x', [null], [5], { id: 'h:empty' }]) {
      writeAnswer = { card: { id: 'x', title: 'X' }, emptiedSections: broken };
      r = await runWahssIO(url, ['move', 'x', 'done', '--project', 'Foo']);
      eq(r.code, 0, `hint: broken emptiedSections (${JSON.stringify(broken)}) still give exit 0`);
      eq(r.out, 'x\tdone\tX\n', 'hint: ...with stdout untouched');
      truthy(!/section heading/.test(r.err), 'hint: ...and no hint');
    }
    // A server without the field: no hint, no board fetched.
    writeAnswer = { card: { id: 'x', title: 'X' } };
    countGet();
    r = await runWahssIO(url, ['move', 'x', 'done', '--project', 'Foo']);
    eq(r.code === 0 && !/section heading/.test(r.err) && boardGets === 0, true,
      'hint: a response without emptiedSections gives silence and fetches no board');

    // wahss related: a read, one line per hit on stdout
    boardAnswer = { columns: columns() };
    r = await runWahssIO(url, ['related', 'The coffee timer is silent after a restart', '--project', 'Foo']);
    eq(r.code, 0, 'related: exit 0 with a hit');
    eq(r.out, 'timer\tbacklog\tThe coffee timer does not ring after a restart\n', 'related: id<TAB>column<TAB>title');
    r = await runWahssIO(url, ['related', 'Photo frames', '--project', 'Foo']);
    eq(r.code + '|' + r.out, '0|', 'related: no hit = no output, exit 0');
  } finally { server.closeAllConnections(); server.close(); }
}

// ── `wahss search` ──
// The CLI's side: which projects are searched, the archive only with --archive, and that a
// project that cannot be read is mentioned on stderr without stopping the search. The matching
// is tested in search-test.ts.
{
  const card = (id, title, description = '') => ({ id, title, description, isHeader: false });
  const boards = {
    Foo: { columns: [{ id: 'backlog', cards: [card('f1', 'MCP-search', ''), card('f2', 'Other', 'mentions mcp in the body')] }] },
    Bar: { columns: [{ id: 'doing', cards: [card('b1', 'Bars card', 'also MCP')] }] },
  };
  const archive = '# Archive\n\n## 2026-11\n\n#### Archived MCP card\n- **Id:** a1\n';
  const call = [];
  const server = createServer((req, res) => {
    call.push(req.url);
    const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }, { name: 'Bar', path: '/tmp/bar/PLAN.md' }, { name: 'Broken', path: '/tmp/t/PLAN.md' }, { name: 'Gone', path: '/tmp/b/PLAN.md', exists: false }], writeFields: WRITE_FIELDS });
    const b = req.url.match(/^\/api\/board\/(.+)$/);
    if (b) return boards[b[1]] ? send(200, boards[b[1]]) : send(500, { error: 'broken' });
    const a = req.url.match(/^\/api\/archive\/(.+)$/);
    if (a) return a[1] === 'Foo' ? send(200, archive, 'text/markdown') : send(404, 'missing', 'text/plain');
    send(404, {});
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    let r = await runWahssIO(url, ['search', 'mcp', '--project', 'Foo']);
    eq(r.code, 0, 'search: exit 0');
    eq(r.out, 'Foo\tbacklog\tf1\tMCP-search\nFoo\tbacklog\tf2\tOther\n    mentions mcp in the body\n', 'search: project<TAB>column<TAB>id<TAB>title, the excerpt below a hit in the body');
    truthy(!call.some(u => u.includes('Bar') || u.startsWith('/api/archive')), 'search: without flags only the given project, and not the archive');

    call.length = 0;
    r = await runWahssIO(url, ['search', 'mcp', '--all-projects', '--archive']);
    eq(r.code, 0, 'search --all-projects: exit 0 despite a broken project');
    eq(r.out.split('\n').filter(l => /^\S/.test(l)).map(l => l.split('\t').slice(0, 3).join(' ')).join(' | '),
      'Foo backlog f1 | Foo archive (2026-11) a1 | Foo backlog f2 | Bar doing b1', 'search --all-projects --archive: both projects and the archive, hits in titles first');
    truthy(/Broken could not be read \(500\)/.test(r.err) && /Gone could not be read/.test(r.err), 'search: projects that could not be read are mentioned on stderr');
    truthy(!/Bar \(the archive\)/.test(r.err), 'search: a 404 for the archive is no error');

    r = await runWahssIO(url, ['search', 'mcp', 'search', '--project', 'Foo']);
    eq(r.out, 'Foo\tbacklog\tf1\tMCP-search\n', 'search: several words without quotes are one query, not only the first word');
    r = await runWahssIO(url, ['search', '--all-projects', 'mcp']);
    eq(r.code, 0, 'search: --all-projects before the query does not swallow it');
    r = await runWahssIO(url, ['search']);
    eq(r.code, 1, 'search: without a query it fails');
    r = await runWahssIO(url, ['search', 'mcp', '--all-projects', '--project', 'Foo']);
    eq(r.code, 1, 'search: --all-projects with --project fails');
    r = await runWahssIO(url, ['search', 'mcp', '--archive=yes', '--project', 'Foo']);
    eq(r.code, 1, 'search: --archive=yes fails (the flag takes no value)');
    r = await runWahssIO(url, ['search', 'mcp', '--project', 'Foo', '--json']);
    const j = JSON.parse(r.out || '{}');
    eq(JSON.stringify([j.total, j.truncated, (j.hits || []).map(h => h.id)]), JSON.stringify([2, false, ['f1', 'f2']]), 'search --json: total, truncated and the hits');
  } finally { server.closeAllConnections(); server.close(); }
}

// ── What the commands say to a person ──
{
  const LIVE = [
    { id: 'c1', title: 'Export to CSV', isHeader: false, description: '' },
  ];
  const ARCHIVE = '# Archive\n\n## 2030-01\n\n#### Old export\n- **Id:** old-1\n\n#### Same start one\n- **Id:** old-2\n\n#### Same start two\n\nText\n';
  let answer: { status: number; body: any; } = { status: 200, body: {} };
  let boardStatus = 200;
  const server = createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields: WRITE_FIELDS });
    if (req.url === '/api/board/Foo') return boardStatus !== 200 ? send(boardStatus, { error: 'cannot be read' }) : send(200, { mtime: 1, columns: [{ id: 'backlog', cards: LIVE }] });
    if (req.url === '/api/archive/Foo') return send(200, ARCHIVE);
    if (req.url === '/api/history/Foo') return send(200, { project: 'Foo', retentionDays: 30, events: [{ ts: '2030-01-31T03:05:09.123Z', action: 'delete', writer: 'me', cardId: 'g', title: 'Gone' }] });
    if (req.url === '/api/cards/Foo/c1' && req.method === 'GET') return send(200, { ...LIVE[0], column: 'backlog' });
    const unknown = { error: 'there is no card with the id "x"', code: 'card-unknown' };
    req.resume();
    req.on('end', () => (req.url === '/api/cards/Foo/c1' ? send(answer.status, answer.body) : send(404, unknown)));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cli = (...args) => runWahssIO(url, [...args, '--project', 'Foo'], { TZ: 'America/New_York' });
  try {
    // A card in the archive
    let r = await cli('show', 'old-1');
    eq([r.code, r.err].join('|'), "1|wahss: 'old-1' is in the archive, with the title \"Old export\". Read it in /tmp/foo/ARCHIVE.md, or under Archive on the board.\n", 'show: an id in the archive says so, and where to read the card');
    truthy(/"Old export"/.test((await cli('show', 'old-export')).err), 'show: ...also by its title');
    r = await cli('show', 'same-start');
    truthy(r.code === 1 && /2 cards in the archive/.test(r.err) && /Same start one/.test(r.err) && /Same start two/.test(r.err), 'show: several archived cards are listed, also one without an id');
    r = await cli('show', 'nowhere');
    eq([r.code, r.err].join('|'), '1|wahss: there is no card with the id "x". An older card can be in git. This finds exactly this text, and upper and lower case matter. In the folder of the project: git log --oneline -S \'nowhere\' -- PLAN-ARCHIVE.md ARCHIVE.md\n', 'show: CONTROL a card that is nowhere gets the ordinary error, and where an older one can be');
    // git finds only what is in the file, so other words than that get no command with them.
    const command = async (...args: string[]) => /-S '(.*)' -- PLAN-ARCHIVE\.md ARCHIVE\.md\n$/.exec((await cli(...args)).err)?.[1];
    eq(JSON.stringify([await command('show', 'kort-g-3'), await command('search', 'card', 'zebra', '--archive')]), JSON.stringify([undefined, undefined]), 'git advice: a title with hyphens and several words get no command');
    const how = (await cli('show', 'kort-g-3')).err;
    truthy(/Search the archive for its id, or for words in quotation marks exactly as they are in the card, and wahss shows the git command that finds it\.\n$/.test(how) && !how.includes('git log'), 'git advice: ...but how to get one');
    const usable = ['2030-01-01:kort-g', '7c8d9e0f-1a2b', '7c8d', 'Zebra', 'Kort G 3'];
    eq(JSON.stringify([...await Promise.all(usable.map(a => command('show', a))), await command('search', 'zebra card', '--archive')]), JSON.stringify([...usable, 'zebra card']), 'git advice: an id, the beginning of one, a word and a phrase are in the command');
    r = await cli('edit', 'old-1', '--size', 'S');
    truthy(r.code === 1 && !/archive/.test(r.err), 'edit: CONTROL an archived card is not looked up for a change');

    r = await cli('show', 'export-to-csv');
    truthy(r.code === 0 && r.err === "wahss: using card c1 for 'export-to-csv'\n", 'show: says which card a title was taken as');

    // A lock
    const lock = (locker, extra = {}) => ({ status: 423, body: { error: 'the card is locked', code: 'card-locked', lock: { lockId: 'L', project: 'Foo', locker, reason: 'why', expiresAt: Date.now() + 60_000 }, ...extra } });
    answer = lock('ui-x');
    r = await cli('edit', 'c1', '--size', 'S');
    truthy(r.code === 4 && /^wahss: the card is locked, because it is open on the board\. Nothing was saved\. The lock has \d+ s left, and is renewed while the card is open\./.test(r.err) && /--wait/.test(r.err), 'lock: a card open on the board, in words, with the time left and --wait');
    truthy(!/423|--force|ui-x/.test(r.err), 'lock: ...without the HTTP status, --force or the id of the tab');
    answer = lock('cli@7');
    r = await cli('edit', 'c1', '--size', 'S');
    truthy(r.code === 4 && /^wahss: the card is locked by cli@7 \(why\)\. Nothing was saved\. The lock has \d+ s left\. /.test(r.err) && !/on the board/.test(r.err), 'lock: another command is named, and nothing is said about the board');
    answer = lock('ui-x', { error: 'locked cards, nothing was saved: a, b', code: 'cards-locked' });
    truthy(/nothing was saved: a, b\. One of them is locked, because it is open on the board\./.test((await cli('edit', 'c1', '--size', 'S')).err), 'lock: a list of locked cards from the server is kept');
    answer = lock('ui-x', { error: 'the lock was not overridden', code: 'lock-held-by-panel', forceRefused: true });
    r = await cli('edit', 'c1', '--size', 'S', '--force');
    truthy(r.code === 4 && /^wahss: the lock was not overridden\./.test(r.err), 'lock: a refused --force keeps the reason from the server');

    // Other errors
    answer = { status: 400, body: { error: 'size must be one of XS, S' } };
    eq((await cli('edit', 'c1', '--size', 'S')).err, 'wahss: size must be one of XS, S\n', 'errors: the message without the HTTP status');
    eq((await cli('edit', 'c1', '--size', 'S', '--json')).err, 'wahss: 400 size must be one of XS, S\n', 'errors: --json keeps the status');
    answer = { status: 400, body: null };
    eq((await cli('edit', 'c1', '--size', 'S')).err, 'wahss: the server answered 400 (Bad Request)\n', 'errors: an answer without a message still says what came');

    // Answers
    answer = { status: 200, body: { card: { id: 'c1', title: 'Export to CSV', checklist: [{ key: 'k1', text: 'a' }, { key: 'k2', text: 'New step' }] } } };
    eq((await cli('checklist', 'c1', 'New step')).out, 'c1\tExport to CSV\nk2\tNew step\n', 'checklist: a new item is printed with its key');
    eq((await cli('checklist', 'c1', '--done', 'k1')).out, 'c1\tExport to CSV\n', 'checklist: CONTROL a ticked item prints only the card');
    eq((await cli('edit', 'c1', '--column', 'waiting')).out, 'c1\twaiting\tExport to CSV\n', 'edit --column: prints the column, as move does');
    eq((await cli('edit', 'c1', '--size', 'S')).out, 'c1\tExport to CSV\n', 'edit: CONTROL without --column the line is as before');
    r = await cli('search', 'zebra');
    eq([r.code, r.out, r.err].join('|'), '0||wahss: no cards match "zebra". Add --archive to search the archive too\n', 'search: no match says so and mentions --archive');
    eq((await cli('search', 'zebra', '--archive')).err, 'wahss: no cards match "zebra"\nwahss: An older card can be in git. This finds exactly this text, and upper and lower case matter. In the folder of the project: git log --oneline -S \'zebra\' -- PLAN-ARCHIVE.md ARCHIVE.md\n', 'search --archive: no match, with the advice for git and not the one for --archive');
    eq((await cli('search', 'csv')).err, '', 'search: CONTROL a match prints nothing on stderr');
    boardStatus = 403;
    eq((await cli('search', 'zebra')).err, 'wahss: Foo could not be read (403), so it was not searched\n', 'search: a project that could not be read is not said to have no match');
    boardStatus = 200;
    r = await cli('history');
    eq(r.out, '2030-01-30 22:05\tdelete\tme\tg\tGone\n', 'history: local time');
    eq(JSON.parse((await cli('history', '--json')).out).events[0].ts, '2030-01-31T03:05:09.123Z', 'history --json: the time as the server sent it');
  } finally { server.closeAllConnections(); server.close(); }
}

// ── `wahss apply --check`, a dry run ──
// The CLI's side: what is sent, what is printed where, and the guards that fail loudly before
// the request. The whole chain is tested in e2e-write-test.ts and write-queue-e2e-test.ts.
{
  const kdir = mkdtempSync(join(tmpdir(), 'wahss-check-cli-'));
  const file = join(kdir, 'ops.json');
  const OPS = [{ op: 'add', ref: 'x', title: 'New' }, { op: 'edit', id: '$x', size: 'S' }, { op: 'add', title: 'Without' }];
  writeFileSync(file, JSON.stringify({ ops: OPS }));
  const CHECK_ANSWER = {
    project: 'Foo', check: true,
    results: [
      { index: 0, op: 'add', id: null, ref: 'x', title: 'New', column: 'backlog' },
      { index: 1, op: 'edit', id: '$x', title: 'New', column: 'backlog' },
      { index: 2, op: 'add', id: null, ref: null, title: 'Without', column: 'backlog' },
    ],
    wouldArchive: [{ id: 'old', title: 'Old card' }],
    notices: ['the card body shrank drastically'],
  };
  const REAL_ANSWER = { project: 'Foo', results: [{ index: 0, op: 'add', id: 'n1', title: 'New', column: 'backlog' }], archived: [] };
  // `pausedAttempts`: how many apply calls get 423 with a pause first. `locked`: every apply call
  // gets 423 with a card lock.
  const startCheckStub = ({ writeFields = WRITE_FIELDS, pausedAttempts = 0, locked = false } = {}) => {
    const seen = [];
    let stillPaused = pausedAttempts;
    const server = createServer((req, res) => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/api/projects') return send(200, { projects: [{ name: 'Foo', path: '/tmp/foo/PLAN.md' }], writeFields });
      if (req.method === 'GET' && req.url === '/api/pause/Foo') return send(200, { project: 'Foo', paused: false });
      if (req.method === 'GET') return send(200, { columns: [] });
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(raw); } catch { /* empty */ }
        seen.push({ method: req.method, url: req.url, body });
        if (stillPaused > 0) {
          stillPaused--;
          return send(423, { error: 'Foo is paused', pause: { project: 'Foo', expiresAt: Date.now() + 600_000 } });
        }
        if (locked) {
          return send(423, {
            error: 'locked cards (nothing was written): card-1 (op 0)', forceRefused: false,
            lock: { lockId: 'l1', project: 'Foo', cardId: 'card-1', locker: 'ui-panel', reason: 'Panel öppen', expiresAt: Date.now() + 90_000 },
          });
        }
        send(200, body && body.check === true ? CHECK_ANSWER : REAL_ANSWER);
      });
    });
    return new Promise<any>(r => server.listen(0, '127.0.0.1', () => {
      r({ server, seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    }));
  };

  try {
    // A valid file, in both orders: the flag must not swallow the file name.
    for (const [name, args] of [['FILE --check', ['apply', file, '--check']], ['--check FILE', ['apply', '--check', file]]]) {
      const { server, seen, url } = await startCheckStub();
      try {
        const r = await runWahssIO(url, [...args, '--project', 'Foo']);
        eq(r.code, 0, `check-cli: apply ${name} exits 0`);
        eq(JSON.stringify(seen.map(s => s.body)), JSON.stringify([{ ops: OPS, check: true }]),
          `check-cli: apply ${name} sends { ops, check: true } with ops untouched`);
        eq(r.out, '0\tadd\t$x\tNew\n1\tedit\t$x\tNew\n2\tadd\t?\tWithout\n',
          `check-cli: apply ${name}, stdout has one line per operation, $ref (or ?) where there is no id`);
        const dry = r.err.indexOf('wahss: this was a check, nothing was saved\n');
        const notice = r.err.indexOf('the card body shrank drastically');
        truthy(dry === 0 && notice > dry, `check-cli: apply ${name}, "dry run, nothing was saved" comes first on stderr, before the notices`);
        const wouldArchive = r.err.indexOf('wahss: a real run would archive "Old card", because Done is full (id old)\n');
        truthy(wouldArchive > dry && wouldArchive < notice,
          `check-cli: apply ${name}, wouldArchive is conditional, after the dry-run line`);
        eq(/^wahss: archived/m.test(r.err), false, `check-cli: apply ${name}, nothing about archived cards (the response has wouldArchive, not archived)`);
      } finally { server.close(); }
    }
    {
      const { server, seen, url } = await startCheckStub();
      try {
        const r = await runWahssIO(url, ['apply', file, '--project', 'Foo']);
        eq(r.code, 0, 'check-cli: CONTROL apply without --check exits 0');
        eq(JSON.stringify(seen.map(s => s.body)), JSON.stringify([{ ops: OPS }]), 'check-cli: apply without --check sends no check key');
        eq(/this was a check/.test(r.err), false, 'check-cli: apply without --check says nothing about a dry run');
      } finally { server.close(); }
    }
    // The guards: exit 1 and nothing sent.
    for (const [name, args, errorRe] of [
      ['--check=true', ['apply', file, '--check=true'], /--check takes no value/],
      ['--check=false', ['apply', file, '--check=false'], /--check takes no value/],
      ['--check --wait', ['apply', file, '--check', '--wait'], /either --check or --wait/],
      ['--check on edit', ['edit', 'C', '--title', 'X', '--check'], /only wahss apply has --check/],
      ['--check on add', ['add', 'Title', '--check'], /only wahss apply has --check/],
      ['--check on archive', ['archive', 'C', '--check'], /only wahss apply has --check/],
      // --check=false is a string, not true, and must not slip past the guard.
      ['--check=false on edit', ['edit', 'C', '--title', 'X', '--check=false'], /only wahss apply has --check/],
    ] as const) {
      const { server, seen, url } = await startCheckStub();
      try {
        const r = await runWahssIO(url, [...args, '--project', 'Foo']);
        eq(r.code, 1, `check-cli: ${name} exits 1`);
        truthy(errorRe.test(r.err), `check-cli: ${name}, the error says why`);
        eq(seen.length, 0, `check-cli: ${name}, no write is sent`);
      } finally { server.close(); }
    }
    // apply takes a closed set of flags. Ignoring an unknown one would write the batch even
    // when it was meant as a dry run (`--dry-run`, `-n`, `--Check`). Those that look like a
    // dry run point to --check, the others only list the flags.
    for (const [name, args, resembles] of [
      ['FILE --dry-run', ['apply', file, '--dry-run'], true],
      ['--dry-run FILE', ['apply', '--dry-run', file], true],
      ['FILE --DRY-RUN', ['apply', file, '--DRY-RUN'], true],
      ['FILE --dryrun', ['apply', file, '--dryrun'], true],
      ['FILE --dry', ['apply', file, '--dry'], true],
      ['FILE --torr', ['apply', file, '--torr'], true],
      ['FILE --checks', ['apply', file, '--checks'], true],
      ['FILE --kontroll', ['apply', file, '--kontroll'], true],
      ['FILE --Check', ['apply', file, '--Check'], true],
      ['FILE -n', ['apply', file, '-n'], true],
      ['FILE -check', ['apply', file, '-check'], true],
      ['FILE --json', ['apply', file, '--json'], false],
      ['FILE --whatever', ['apply', file, '--whatever'], false],
      ['FILE OTHER', ['apply', file, 'other.json'], false],
    ] as const) {
      const { server, seen, url } = await startCheckStub();
      try {
        const r = await runWahssIO(url, [...args, '--project', 'Foo']);
        eq(r.code, 1, `check-cli: apply ${name} exits 1`);
        truthy(/--check, --project/.test(r.err) && /Nothing was saved\./.test(r.err),
          `check-cli: apply ${name}, the error lists the allowed flags and says that nothing was saved`);
        eq(/To check without saving/.test(r.err), resembles,
          `check-cli: apply ${name}, ${resembles ? 'points' : 'does not point'} to --check`);
        eq(seen.length, 0, `check-cli: apply ${name}, no write is sent`);
      } finally { server.close(); }
    }
    // The flags are checked before the file is read, so the error is about the flag.
    {
      const { server, url } = await startCheckStub();
      try {
        const r = await runWahssIO(url, ['apply', join(kdir, 'no-such.json'), '--dry-run', '--project', 'Foo']);
        truthy(r.code === 1 && /unknown option --dry-run/.test(r.err) && !/could not be read/.test(r.err),
          'check-cli: the flag guard comes before reading the file');
      } finally { server.close(); }
    }
    // The allowed forms still work: the lock flags, which main() takes out before the command,
    // the three spellings of the project flag, stdin and the end-of-flags marker.
    const run = (url, args, stdin) => new Promise<any>(r => {
      const child = spawn('node', [WAHSS_BIN, ...args], { env: CLI_ENV({ WAHSS_URL: url }) });
      if (stdin !== undefined) child.stdin.end(stdin);
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('close', code => r({ code, out, err }));
    });
    for (const [name, args, stdin] of [
      ['--wait', ['apply', file, '--wait', '--project', 'Foo']],
      ['--force', ['apply', file, '--force', '--project', 'Foo']],
      ['--no-lock', ['apply', file, '--no-lock', '--project', 'Foo']],
      ['--project X', ['apply', file, '--project', 'Foo']],
      ['--projekt X', ['apply', file, '--projekt', 'Foo']],
      ['--project=X', ['apply', file, '--project=Foo']],
      ['apply -', ['apply', '-', '--project', 'Foo'], JSON.stringify({ ops: OPS })],
      ['apply -- FILE', ['apply', '--project', 'Foo', '--', file]],
    ]) {
      const { server, seen, url } = await startCheckStub();
      try {
        const r = await run(url, args, stdin);
        eq(r.code, 0, `check-cli: CONTROL apply with ${name} exits 0`);
        eq(seen.length, 1, `check-cli: CONTROL apply with ${name} sends the write`);
      } finally { server.close(); }
    }
    // A dry run on a locked card: exit 4 as usual, but the advice must fit something that
    // never writes. Not "--wait", which fails together with --check, and not "--force to write
    // anyway".
    {
      const { server, url } = await startCheckStub({ locked: true });
      try {
        const dry = await runWahssIO(url, ['apply', file, '--check', '--project', 'Foo']);
        eq(dry.code, 4, 'check-cli: --check on a locked card exits 4');
        truthy(/The check saved nothing/.test(dry.err),
          'check-cli: --check on a locked card gets the advice for a dry run');
        eq(/--wait|--force/.test(dry.err), false, 'check-cli: ...and no advice about --wait or --force');
        const real = await runWahssIO(url, ['apply', file, '--project', 'Foo']);
        truthy(real.code === 4 && /--wait/.test(real.err) && !/--force/.test(real.err),
          'check-cli: CONTROL a real apply on a locked card gets the advice about --wait');
      } finally { server.close(); }
    }
    // A server that announces apply but not check would ignore the field and write, so the CLI
    // fails before the request.
    {
      const { server, seen, url } = await startCheckStub({ writeFields: { ...WRITE_FIELDS, apply: ['ops', 'mtime'] } });
      try {
        const r = await runWahssIO(url, ['apply', file, '--check', '--project', 'Foo']);
        eq(r.code, 1, 'check-cli: --check on a server without the check field exits 1');
        truthy(/does not know check on apply/.test(r.err) && /launchctl kickstart/.test(r.err),
          'check-cli: ...with the message about restarting');
        eq(seen.length, 0, 'check-cli: ...and nothing is sent');
      } finally { server.close(); }
    }
    // The pause is not released within the limit: "--wait waits longer" cannot be followed,
    // since --check --wait fails. The limit is set to 0, so the CLI gives up at once.
    {
      const { server, url } = await startCheckStub({ pausedAttempts: 100 });
      try {
        const dry = await runWahssIO(url, ['apply', file, '--check', '--project', 'Foo'], { WAHSS_PAUSE_WAIT_MS: '0' });
        eq(dry.code, 4, 'check-cli: --check when the pause is not released exits 4');
        truthy(/The check saved nothing/.test(dry.err),
          'check-cli: --check during a pause gets the advice for a dry run');
        eq(/--wait waits longer/.test(dry.err), false, 'check-cli: ...and no advice about --wait');
        const real = await runWahssIO(url, ['apply', file, '--project', 'Foo'], { WAHSS_PAUSE_WAIT_MS: '0' });
        truthy(real.code === 4 && /--wait waits longer/.test(real.err),
          'check-cli: CONTROL a real apply during a pause keeps the advice about --wait');
      } finally { server.close(); }
    }
    // During a pause the CLI waits it out as for a real write, and then does the dry run.
    {
      const { server, seen, url } = await startCheckStub({ pausedAttempts: 1 });
      try {
        const r = await runWahssIO(url, ['apply', file, '--check', '--project', 'Foo']);
        eq(r.code, 0, 'check-cli: --check during a pause waits it out and exits 0');
        eq(seen.map(s => s.body && s.body.check).join(','), 'true,true', 'check-cli: ...both attempts are dry runs');
        truthy(/waited \d+ s for a commit/.test(r.err) && /this was a check/.test(r.err),
          'check-cli: ...and stderr mentions both the wait and the dry run');
      } finally { server.close(); }
    }
  } finally {
    rmSync(kdir, { recursive: true, force: true });
  }
}

// ── A wahss-ops.json left behind ──
// `wahss projects` mentions an ops file that lies unused in the project, but never changes
// stdout or the exit code, and `wahss list` says nothing. After a successful `wahss apply` the
// CLI says that the file should go, and never deletes it. The stub's project is a real temp
// folder, since finding the project and its root goes against the disk.
{
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wahss-opsfile-')));
  const proj = join(root, 'proj');
  const wt = join(proj, '.claude', 'worktrees', 'x');
  const sub = join(proj, 'src', 'deep');
  const outside = join(root, 'outside');
  for (const d of [join(proj, '.git'), join(wt, 'src'), sub, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(wt, '.git'), 'gitdir: ' + join(proj, '.git', 'worktrees', 'x') + '\n');   // worktree: .git is a file
  writeFileSync(join(proj, 'PLAN.md'), '# Plan\n');
  const OPS_JSON = JSON.stringify({ ops: [{ op: 'add', title: 'New' }] });
  const opsI = (d) => join(d, 'wahss-ops.json');
  const clear = () => { for (const d of [proj, wt]) rmSync(opsI(d), { recursive: true, force: true }); };
  const folder = join(proj, 'plan-changes');
  const lines = (err) => err.split('\n').filter(r => r.includes('wahss-ops.json'));

  const startOpsStub = ({ applyStatus = 200, dir = proj } = {}) => {
    const seen = [];
    const server = createServer((req, res) => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/api/projects') {
        return send(200, { projects: [{ name: 'Foo', path: join(dir, 'PLAN.md'), exists: true, counts: { doing: 1 }, due: 0 }], writeFields: WRITE_FIELDS });
      }
      if (req.method === 'GET') return send(200, { mtime: 1, columns: [] });
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(raw); } catch { /* empty */ }
        seen.push({ method: req.method, url: req.url, body });
        if (applyStatus !== 200) return send(applyStatus, { error: 'rejected' });
        send(200, { project: 'Foo', check: body && body.check === true ? true : undefined,
          results: [{ index: 0, op: 'add', id: 'n1', title: 'New', column: 'backlog' }], archived: [] });
      });
    });
    return new Promise<any>(r => server.listen(0, '127.0.0.1', () => {
      r({ server, seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    }));
  };

  try {
    const { server, url } = await startOpsStub();
    try {
      // Without the file: no line, and a stdout to compare with.
      const baseArgs = await runWahssIO(url, ['projects'], {}, proj);
      eq(baseArgs.code, 0, 'opsfile: projects without the file exits 0');
      eq(baseArgs.err, '', 'opsfile: projects without the file, stderr is empty');
      truthy(/^Foo\tOK\tdoing:1 due:0\n$/.test(baseArgs.out), 'opsfile: projects without the file, stdout is the project line');

      writeFileSync(opsI(proj), OPS_JSON);
      const r1 = await runWahssIO(url, ['projects'], {}, proj);
      eq(r1.code, 0, 'opsfile: projects with the file exits 0');
      eq(r1.out, baseArgs.out, 'opsfile: projects with the file, stdout is byte-identical to the run without it');
      eq(lines(r1.err).length, 1, 'opsfile: projects with the file, one line on stderr');
      truthy(r1.err.includes(opsI(proj) + ' has changes for the board') && r1.err.includes(`wahss apply ${opsI(proj)} --check`) && r1.err.includes(`wahss apply ${opsI(proj)} && rm ${opsI(proj)}`),
        'opsfile: the line says where the file is, how to do a dry run, and to remove it in the same step');
      eq(r1.out.includes('wahss-ops'), false, 'opsfile: nothing about the file on stdout');

      const r2 = await runWahssIO(url, ['projects'], {}, sub);
      eq(r2.code, 0, 'opsfile: projects from a subfolder exits 0');
      eq(lines(r2.err).length, 1, 'opsfile: projects from a subfolder, the line is there');

      const r3 = await runWahssIO(url, ['projects'], {}, outside);
      eq(r3.code, 0, 'opsfile: projects outside every project exits 0');
      eq(r3.err, '', 'opsfile: projects outside every project, no line and no error');
      eq(r3.out, baseArgs.out, 'opsfile: projects outside every project, stdout untouched');

      // A worktree, where .git is a file. The ops file is only in the project root and the
      // current folder in the worktree: one line.
      const r4 = await runWahssIO(url, ['projects'], {}, join(wt, 'src'));
      eq(lines(r4.err).length, 1, 'opsfile: a file only in the main folder, run from a worktree, one line');
      truthy(r4.err.includes(opsI(proj)), 'opsfile: ...with the main folder\'s path');
      rmSync(opsI(proj));
      writeFileSync(opsI(wt), '[]');
      const r5 = await runWahssIO(url, ['projects'], {}, join(wt, 'src'));
      eq(lines(r5.err).length, 1, 'opsfile: a file in the worktree\'s root, run from the worktree, the line is there');
      truthy(r5.err.includes(opsI(wt)), 'opsfile: ...with the worktree\'s path');
      const r5b = await runWahssIO(url, ['projects'], {}, proj);
      eq(lines(r5b.err).length, 0, 'opsfile: the worktree\'s file is not seen from the main folder');
      writeFileSync(opsI(proj), OPS_JSON);
      const r6 = await runWahssIO(url, ['projects'], {}, wt);
      const sv6 = lines(r6.err);
      eq(sv6.length, 2, 'opsfile: files in both roots, two lines');
      truthy(sv6.some(r => r.includes(opsI(wt))) && sv6.some(r => r.includes(opsI(proj))), 'opsfile: ...with a path each');
      clear();

      // The folder that the guide for cloud sessions uses. Only files that end in .json count.
      mkdirSync(join(folder, 'x.json'), { recursive: true });
      for (const name of ['b.json', 'a.json', 'README.md']) writeFileSync(join(folder, name), OPS_JSON);
      const named = (err: string) => [...err.matchAll(/^wahss: (\S+) has changes for the board/gm)].map(m => m[1]);
      const inFolder = await runWahssIO(url, ['projects'], {}, sub);
      eq(inFolder.code, 0, 'opsfile: projects with files in plan-changes exits 0');
      eq(inFolder.out, baseArgs.out, 'opsfile: projects with files in plan-changes, stdout untouched');
      eq(named(inFolder.err).join('\n'), [join(folder, 'a.json'), join(folder, 'b.json')].join('\n'), 'opsfile: each .json file in plan-changes has a line, and nothing else there');
      eq(named((await runWahssIO(url, ['projects'], {}, join(wt, 'src'))).err).join('\n'), [join(folder, 'a.json'), join(folder, 'b.json')].join('\n'), 'opsfile: plan-changes in the main folder is seen from a worktree');
      const ran = await runWahssIO(url, ['apply', join(folder, 'a.json')], {}, proj);
      truthy(ran.err.includes(`wahss: ${join(folder, 'a.json')} has been applied`), 'opsfile: apply says that a file in plan-changes should go');
      const after = await runWahssIO(url, ['projects'], {}, proj);
      truthy(!/not applied/.test(after.err) && after.err.includes('If they are not on the board yet: wahss apply') && after.err.includes('If they are, only remove the file.'), 'opsfile: a file that has been applied is not said to be waiting');
      rmSync(folder, { recursive: true });
      // A folder that cannot be read does not hide the other file.
      writeFileSync(folder, ''); writeFileSync(opsI(proj), OPS_JSON);
      const noFolder = await runWahssIO(url, ['projects'], {}, proj);
      eq(`${noFolder.code} ${named(noFolder.err).join('\n')}`, `0 ${opsI(proj)}`, 'opsfile: plan-changes is a file, and wahss-ops.json is still mentioned');
      rmSync(folder); clear();

      // A shell must read the path in the line back to exactly the path, also with spaces and
      // an apostrophe in the folder's name.
      {
        const odd = join(root, "my folder with ' and blank");
        mkdirSync(join(odd, '.git'), { recursive: true });
        writeFileSync(join(odd, 'PLAN.md'), '# Plan\n');
        writeFileSync(opsI(odd), OPS_JSON);
        const st = await startOpsStub({ dir: odd });
        try {
          const r = await runWahssIO(st.url, ['projects'], {}, odd);
          eq(r.code, 0, 'opsfile: projects in a folder with a space and an apostrophe exits 0');
          const m = /^wahss: (.*) has changes for the board/m.exec(r.err);
          truthy(m, 'opsfile: the line is there for a folder with special characters');
          const back = m ? spawnSync('sh', ['-c', 'printf %s ' + m[1]], { encoding: 'utf8' }).stdout : null;
          eq(back, opsI(odd), 'opsfile: the shell reads the quoted path back to exactly the path');
        } finally { st.server.close(); }
      }
      // This check must never stop `wahss projects`: with the current folder deleted,
      // process.cwd() throws.
      {
        const gone = join(root, 'gone');
        mkdirSync(gone);
        const child = spawn('sh', ['-c', 'cd "$d" && rmdir "$d" && exec node "$bin" projects'],
          { env: CLI_ENV({ WAHSS_URL: url, d: gone, bin: WAHSS_BIN }) });
        let out = '', err = '';
        child.stdout.on('data', x => { out += x; });
        child.stderr.on('data', x => { err += x; });
        const code = await new Promise<any>(res => child.on('close', res));
        eq(code, 0, 'opsfile: projects from a deleted folder exits 0');
        eq(out, baseArgs.out, 'opsfile: projects from a deleted folder, stdout is byte-identical to an ordinary run');
        eq(err, '', 'opsfile: projects from a deleted folder, no error line');
      }

      // The search upwards stops at the project folder: a project without a .git of its own,
      // inside another repo, must not pick up a file above it.
      rmSync(join(proj, '.git'), { recursive: true });
      mkdirSync(join(root, '.git'));
      writeFileSync(opsI(root), OPS_JSON);
      writeFileSync(opsI(proj), OPS_JSON);
      const r6b = await runWahssIO(url, ['projects'], {}, sub);
      eq(lines(r6b.err).filter(r => r.includes(opsI(root))).length, 0, 'opsfile: a file above the project folder does not count');
      eq(lines(r6b.err).length, 1, 'opsfile: ...but the project\'s own file does (one line)');
      rmSync(opsI(root));
      rmSync(opsI(proj));
      rmSync(join(root, '.git'), { recursive: true });
      mkdirSync(join(proj, '.git'));

      // A folder with that name is no ops file; an empty file is.
      mkdirSync(opsI(proj));
      const r7 = await runWahssIO(url, ['projects'], {}, proj);
      eq(r7.code, 0, 'opsfile: a folder with the file\'s name, exit 0');
      eq(r7.err, '', 'opsfile: a folder with the file\'s name gives no line');
      rmSync(opsI(proj), { recursive: true });
      writeFileSync(opsI(proj), '');
      const r8 = await runWahssIO(url, ['projects'], {}, proj);
      eq(lines(r8.err).length, 1, 'opsfile: an empty file gives a line');

      for (const args of [['list', '--json'], ['list']]) {
        const withFile = await runWahssIO(url, args, {}, proj);
        clear();
        const without = await runWahssIO(url, args, {}, proj);
        eq(withFile.code, without.code, `opsfile: ${args.join(' ')} with the file, the same exit code`);
        eq(withFile.out, without.out, `opsfile: ${args.join(' ')} with the file, stdout untouched`);
        eq(withFile.err, without.err, `opsfile: ${args.join(' ')} with the file, stderr untouched`);
        eq(lines(withFile.err).length, 0, `opsfile: ${args.join(' ')}, no line about the file`);
        writeFileSync(opsI(proj), OPS_JSON);
      }

      // apply: the line comes after the file has really been applied, never after --check.
      const a1 = await runWahssIO(url, ['apply', 'wahss-ops.json'], {}, proj);
      eq(a1.code, 0, 'opsfile: applying the ops file exits 0');
      truthy(a1.err.includes(`wahss: ${opsI(proj)} has been applied`), 'opsfile: apply says that the file should go');
      eq(existsSync(opsI(proj)), true, 'opsfile: the CLI never deletes the file');
      eq(a1.out, '0\tadd\tn1\tNew\n', 'opsfile: apply, stdout is only the result line');
      const a2 = await runWahssIO(url, ['apply', opsI(proj), '--check'], {}, proj);
      eq(a2.code, 0, 'opsfile: apply --check exits 0');
      eq(lines(a2.err).length, 0, 'opsfile: apply --check gives no line about an applied file');
      const other = join(root, 'other.json');
      writeFileSync(other, OPS_JSON);
      const a3 = await runWahssIO(url, ['apply', other], {}, proj);
      eq(a3.code, 0, 'opsfile: applying another file exits 0');
      eq(a3.err.includes('has been applied'), false, 'opsfile: another file gives no line');
      const a4 = await runWahssIO(url, ['apply', opsI(proj), '--project', 'Foo'], {}, outside);
      eq(a4.err.includes('has been applied'), false, 'opsfile: a current folder outside the project gives no line');
    } finally { server.close(); }

    // With the server down `wahss projects` behaves as without the file. The port is closed,
    // so the same address refuses.
    {
      const { server, url } = await startOpsStub();
      server.close();
      writeFileSync(opsI(proj), OPS_JSON);
      const withFile = await runWahssIO(url, ['projects'], {}, proj);
      clear();
      const without = await runWahssIO(url, ['projects'], {}, proj);
      eq(withFile.code, without.code, 'opsfile: server down, the same exit code with and without the file');
      eq(withFile.err, without.err, 'opsfile: server down, no second error line');
      eq(withFile.out, without.out, 'opsfile: server down, stdout untouched');
    }
    {
      const { server, url } = await startOpsStub({ applyStatus: 400 });
      try {
        writeFileSync(opsI(proj), OPS_JSON);
        const r = await runWahssIO(url, ['apply', opsI(proj)], {}, proj);
        eq(r.code, 1, 'opsfile: rejected apply exits 1');
        eq(r.err.includes('has been applied'), false, 'opsfile: a rejected apply gives no line about an applied file');
      } finally { server.close(); }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
